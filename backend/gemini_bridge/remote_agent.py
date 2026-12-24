#!/usr/bin/env python3
"""Zero-dependency remote POSIX worker for Gemini Bridge SSH workspaces.

Communicates over stdin/stdout using JSON-Lines RPC frames so the local
Gemini Bridge service can safely read, search, patch, run Git, and execute
commands inside owner-registered remote directories without exposing any
network ports on the remote machine.
"""
import base64
import bisect
import codecs
import difflib
import fnmatch
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid

MAX_READ_BYTES = 1024 * 1024
MAX_FILE = 8 * 1024 * 1024
RESPONSE_LIMIT = 48_000
WRITE_FILE_LIMIT = 96 * 1024
LOG_LIMIT = 64_000
MAX_ACTIVE_CMDS = 6
MAX_SEARCH_FILE_BYTES = 4 * 1024 * 1024
MAX_REGEX_LINE_CHARS = 32_768
REGEX_SEARCH_TIMEOUT = 5.0

_BLOCKED_SYSTEM = (
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/etc",
    "/private/etc",
)

_WRITERS_LOCK = threading.Lock()
_TRASH_LOCK = threading.Lock()
_TRASH_PENDING = {}
_JOBS_LOCK = threading.Lock()
_JOBS = {}


def _state_root() -> Path:
    env_dir = os.environ.get("GEMINI_BRIDGE_REMOTE_STATE_DIR")
    if env_dir:
        root = Path(env_dir).expanduser()
    else:
        xdg = os.environ.get("XDG_STATE_HOME")
        base = Path(xdg).expanduser() if xdg else (Path.home() / ".local" / "state")
        root = base / "gemini-bridge-remote"
    try:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        return root
    except OSError:
        uid = getattr(os, "getuid", lambda: 0)()
        fallback = Path(tempfile.gettempdir()) / f"gemini-bridge-remote-{uid}"
        fallback.mkdir(mode=0o700, parents=True, exist_ok=True)
        return fallback


def _blocked_roots() -> tuple[Path, ...]:
    home = Path.home()
    items = [
        home / ".ssh",
        home / ".gnupg",
        home / ".aws",
        home / ".kube",
        home / ".config",
        home / ".mozilla",
        home / ".local" / "share" / "keyrings",
        *(Path(p) for p in _BLOCKED_SYSTEM),
    ]
    out = []
    for p in items:
        try:
            out.append(p.resolve())
        except OSError:
            out.append(p)
    return tuple(out)


def _is_relative_to(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def _resolve_checkout(raw_checkout: str) -> Path:
    if not isinstance(raw_checkout, str) or not raw_checkout or "\x00" in raw_checkout:
        raise ValueError("Invalid remote checkout path.")
    p = Path(raw_checkout).expanduser()
    if not p.is_absolute():
        raise ValueError("Remote checkout path must be absolute.")
    resolved = p.resolve()
    blocked = _blocked_roots()
    if any(_is_relative_to(resolved, b) for b in blocked):
        raise PermissionError("Remote checkout is inside a protected directory.")
    if not resolved.is_dir():
        raise FileNotFoundError(f"Remote checkout is not available: {resolved}")
    return resolved


def _check_no_symlinks_inside(checkout: Path, target: Path) -> None:
    rel = target.relative_to(checkout)
    cur = checkout
    for part in rel.parts:
        cur = cur / part
        try:
            st = cur.lstat()
        except FileNotFoundError:
            break
        if stat.S_ISLNK(st.st_mode):
            raise PermissionError("Symlinks are not allowed inside remote workspaces.")


def _resolve_in_checkout(checkout: Path, raw_path: str, *, allow_git: bool = False) -> Path:
    if not isinstance(raw_path, str) or "\x00" in raw_path:
        raise ValueError("Invalid remote path.")
    raw = raw_path.strip() or "."
    p = Path(raw)
    if p.is_absolute():
        candidate = p
    else:
        if any(part == ".." for part in PurePosixPath(raw).parts):
            raise PermissionError("Path must stay inside the remote checkout.")
        candidate = checkout / raw
    resolved = candidate.resolve()
    if not _is_relative_to(resolved, checkout):
        raise PermissionError("Path must stay in the selected remote checkout.")
    rel = resolved.relative_to(checkout)
    if not allow_git and any(part.lower() == ".git" for part in rel.parts):
        raise PermissionError("Git metadata is not a project document.")
    if any(_is_relative_to(resolved, b) for b in _blocked_roots()):
        raise PermissionError("This path is outside the allowed filesystem.")
    _check_no_symlinks_inside(checkout, candidate if _is_relative_to(candidate, checkout) else resolved)
    return resolved


def _open_read_nofollow(checkout: Path, target: Path) -> int:
    if os.name == "nt":
        # Only used during local Windows unit testing of remote_agent.py
        return os.open(target, os.O_RDONLY | getattr(os, "O_BINARY", 0))
    rel_parts = target.relative_to(checkout).parts
    dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
    file_flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    if not rel_parts:
        raise ValueError("Only regular files may be read.")
    parent = os.open(checkout, dir_flags)
    try:
        for part in rel_parts[:-1]:
            nxt = os.open(part, dir_flags, dir_fd=parent)
            os.close(parent)
            parent = nxt
        return os.open(rel_parts[-1], file_flags, dir_fd=parent)
    finally:
        os.close(parent)


def _file_stamp(path: Path):
    try:
        s = path.stat()
    except (FileNotFoundError, NotADirectoryError):
        return None
    if os.name == "nt":
        return [s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns]
    return [s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns]


def _read_text(checkout: Path, path: Path) -> tuple[str, str]:
    fd = _open_read_nofollow(checkout, path)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Only regular UTF-8 text files are supported.")
        raw = stream.read(MAX_FILE + 1)
    if len(raw) > MAX_FILE or b"\x00" in raw:
        raise ValueError("Use read_file for binary files or files above 8 MiB.")
    return hashlib.sha256(raw).hexdigest(), raw.decode("utf-8")


def _unified(before: str, after: str, label: str) -> str:
    return "".join(
        difflib.unified_diff(
            before.splitlines(True),
            after.splitlines(True),
            fromfile=f"a/{label}",
            tofile=f"b/{label}",
        )
    )


def _trailing_ws_pattern(needle: str):
    if not needle.strip():
        return None
    parts = needle.split("\n")
    pieces = []
    for idx, part in enumerate(parts):
        trimmed = part.rstrip(" \t")
        if idx < len(parts) - 1:
            pieces.append(re.escape(trimmed) + r"[ \t]*\r?\n")
        elif trimmed:
            pieces.append(re.escape(trimmed) + r"[ \t]*(?=\r?\n|$)")
        elif part:
            pieces.append(r"[ \t]*(?=\r?\n|$)")
    return re.compile("".join(pieces))


def _line_offsets(text: str) -> list[int]:
    offsets = [0]
    for m in re.finditer(r"\n", text):
        offsets.append(m.end())
    return offsets


def _apply_edits(before: str, edits: list[dict], *, notes: list[str] | None = None) -> str:
    offsets = _line_offsets(before)
    spans = []
    for index, edit in enumerate(edits, 1):
        old_text = edit["old_text"]
        new_text = edit["new_text"]
        start_line = edit.get("start_line")
        hits = []
        pos = 0
        while True:
            found = before.find(old_text, pos)
            if found == -1:
                break
            hits.append((found, found + len(old_text)))
            pos = found + 1
        if not hits:
            pat = _trailing_ws_pattern(old_text)
            if pat is not None:
                hits = [(m.start(), m.end()) for m in pat.finditer(before)]
        if not hits:
            raise ValueError(f"Edit {index}: old_text does not match; re-read file.")
        chosen = None
        if start_line is not None:
            if start_line > len(offsets):
                raise ValueError(f"Edit {index}: start_line {start_line} exceeds file length.")
            line_start = offsets[start_line - 1]
            line_end = offsets[start_line] if start_line < len(offsets) else len(before)
            in_line = [h for h in hits if line_start <= h[0] < line_end]
            if len(in_line) == 1:
                chosen = in_line[0]
            elif len(in_line) > 1:
                raise ValueError(f"Edit {index}: multiple matches on line {start_line}; provide more context.")
            elif len(hits) == 1:
                chosen = hits[0]
                actual_line = bisect.bisect_right(offsets, chosen[0])
                if notes is not None:
                    notes.append(f"Edit {index}: start_line {start_line} missed; applied unique match at line {actual_line}.")
            else:
                lines = [bisect.bisect_right(offsets, h[0]) for h in hits[:5]]
                raise ValueError(f"Edit {index}: old_text matched at lines {lines}, not line {start_line}.")
        else:
            if len(hits) > 1:
                lines = [bisect.bisect_right(offsets, h[0]) for h in hits[:5]]
                raise ValueError(f"Edit {index}: old_text matches {len(hits)} places (lines {lines}); pass start_line or more context.")
            chosen = hits[0]
        spans.append((chosen[0], chosen[1], new_text))
    spans.sort(key=lambda item: (item[0], item[1]))
    for prev, nxt in zip(spans, spans[1:]):
        if prev[1] > nxt[0]:
            raise ValueError("Edits overlap; combine overlapping replacements into one edit.")
    out = []
    cursor = 0
    for start, end, replacement in spans:
        out.append(before[cursor:start])
        out.append(replacement)
        cursor = end
    out.append(before[cursor:])
    return "".join(out)


def _write_atomic(path: Path, data: bytes, overwrite: bool) -> tuple[bool, int]:
    if not path.parent.is_dir():
        raise FileNotFoundError(f"Parent directory does not exist: {path.parent}")
    mode = 0o600
    exists = False
    try:
        info = path.lstat()
        exists = True
        if not overwrite:
            raise FileExistsError("Set overwrite=true to replace this file.")
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("Only regular files may be replaced.")
        mode = stat.S_IMODE(info.st_mode) & 0o777
    except FileNotFoundError:
        pass
    fd, tmp_name = tempfile.mkstemp(prefix=".gemini-write-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            if os.name != "nt":
                os.fchmod(stream.fileno(), mode)
        os.replace(tmp_name, path)
    finally:
        Path(tmp_name).unlink(missing_ok=True)
    return exists, len(data)


def _run_git(checkout: Path, args: list[str], timeout: float = 15.0) -> subprocess.CompletedProcess:
    git_bin = shutil.which("git")
    if not git_bin:
        raise FileNotFoundError("git is not installed on the remote host.")
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_OPTIONAL_LOCKS"] = "0"
    env.setdefault("LC_ALL", "C.UTF-8")
    return subprocess.run(
        [git_bin, "--no-optional-locks", "-c", "core.fsmonitor=false", "-C", str(checkout), *args],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        env=env,
    )


def _op_ping(_params: dict) -> dict:
    shell = "/bin/bash" if (os.name != "nt" and os.path.isfile("/bin/bash") and os.access("/bin/bash", os.X_OK)) else "/bin/sh"
    return {
        "ok": True,
        "os": sys.platform,
        "python": sys.version.split()[0],
        "has_git": bool(shutil.which("git")),
        "has_rg": bool(shutil.which("rg")),
        "shell": shell,
        "home": str(Path.home()),
    }


def _op_probe(params: dict) -> dict:
    info = _op_ping(params)
    raw_root = params.get("remote_root")
    if raw_root:
        checkout = _resolve_checkout(raw_root)
        info["remote_root"] = str(checkout)
        info["exists"] = True
        info["is_dir"] = checkout.is_dir()
        info["writable"] = os.access(checkout, os.W_OK)
        info["is_git"] = (checkout / ".git").exists()
    return info


def _instruction_data(checkout: Path, configured: list[str], auto_instructions: bool = True, limit: int = 32768) -> dict:
    enabled = bool(auto_instructions) and isinstance(limit, int) and limit > 0
    remaining = min(limit, 65536) if enabled else 0
    paths, inline = [], []
    candidates = configured or ["AGENTS.md", "CLAUDE.md"]
    for rel in candidates:
        try:
            target = _resolve_in_checkout(checkout, rel)
            if configured:
                paths.append(target.as_posix())
            if not remaining or not stat.S_ISREG(target.lstat().st_mode):
                continue
            fd = _open_read_nofollow(checkout, target)
            with os.fdopen(fd, "rb") as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    continue
                data = stream.read(remaining + 1)
            truncated = len(data) > remaining
            content = codecs.getincrementaldecoder("utf-8-sig")().decode(data[:remaining], final=not truncated)
            if "\x00" in content:
                continue
        except (OSError, ValueError, RuntimeError):
            continue
        inline.append({"path": target.as_posix(), "content": content, "truncated": truncated})
        remaining -= len(data[:remaining])
        if not configured:
            paths.append(target.as_posix())
            break
    return {"instructions": paths, "inline_instructions": inline}


def _op_instructions(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    return _instruction_data(
        checkout,
        params.get("configured") or [],
        auto_instructions=params.get("auto_instructions", True),
        limit=params.get("limit", 32768),
    )


def _op_describe(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    head = branch = None
    changes = []
    worktrees = []
    if (checkout / ".git").exists() and shutil.which("git"):
        try:
            r_head = _run_git(checkout, ["rev-parse", "--short", "HEAD"], timeout=10)
            if r_head.returncode == 0:
                head = r_head.stdout.decode("utf-8", "replace").strip() or None
            r_br = _run_git(checkout, ["branch", "--show-current"], timeout=10)
            if r_br.returncode == 0:
                branch = r_br.stdout.decode("utf-8", "replace").strip() or "(detached)"
            r_st = _run_git(checkout, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"], timeout=10)
            if r_st.returncode == 0:
                changes = [e.decode("utf-8", "replace") for e in r_st.stdout.split(b"\x00") if e]
            r_wt = _run_git(checkout, ["worktree", "list", "--porcelain", "-z"], timeout=10)
            if r_wt.returncode == 0:
                for rec in r_wt.stdout.split(b"\x00\x00"):
                    parts = rec.split(b"\x00")
                    if not parts or not parts[0].startswith(b"worktree "):
                        continue
                    if any(p.startswith(b"prunable") for p in parts):
                        continue
                    wt_path = parts[0][9:].decode("utf-8", "replace")
                    wt_ref = next(
                        (p[7:].decode("utf-8", "replace").removeprefix("refs/heads/") for p in parts if p.startswith(b"branch ")),
                        "(detached)",
                    )
                    worktrees.append({"path": wt_path, "branch": wt_ref})
        except (OSError, subprocess.SubprocessError):
            pass
    shell = "/bin/bash" if (os.name != "nt" and os.path.isfile("/bin/bash") and os.access("/bin/bash", os.X_OK)) else "/bin/sh"
    return {
        "checkout": checkout.as_posix(),
        "branch": branch,
        "head": head,
        "changes": changes[:80],
        "change_count": len(changes),
        "worktrees": worktrees[:64],
        "worktree_count": len(worktrees),
        "remote_os": sys.platform,
        "remote_shell": shell,
        **_instruction_data(
            checkout,
            params.get("configured") or [],
            auto_instructions=params.get("auto_instructions", True),
            limit=params.get("limit", 32768),
        ),
    }


def _op_stat(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    target = _resolve_in_checkout(checkout, params.get("path", "."), allow_git=bool(params.get("allow_git")))
    try:
        st = target.stat()
    except (FileNotFoundError, NotADirectoryError):
        return {"path": target.as_posix(), "exists": False, "kind": None, "stamp": None}
    kind = "directory" if stat.S_ISDIR(st.st_mode) else "file" if stat.S_ISREG(st.st_mode) else "special"
    return {
        "path": target.as_posix(),
        "exists": True,
        "kind": kind,
        "size": st.st_size,
        "stamp": _file_stamp(target),
    }


def _op_list_dir(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    folder = _resolve_in_checkout(checkout, params.get("path", "."))
    if not folder.is_dir():
        raise NotADirectoryError(f"Not a directory: {folder}")
    offset = int(params.get("offset", 0))
    limit = int(params.get("limit", 100))
    with os.scandir(folder) as entries:
        page = sorted(entries, key=lambda e: e.name)[offset:offset + limit + 1]
    listing = []
    for entry in page[:limit]:
        info = entry.stat(follow_symlinks=False)
        kind = (
            "symlink" if stat.S_ISLNK(info.st_mode) else
            "directory" if stat.S_ISDIR(info.st_mode) else
            "file" if stat.S_ISREG(info.st_mode) else "special"
        )
        listing.append({"name": entry.name, "type": kind, "bytes": info.st_size})
    return {
        "path": folder.as_posix(),
        "entries": listing,
        "next_offset": offset + limit if len(page) > limit else None,
    }


def _op_read_file(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    target = _resolve_in_checkout(checkout, params["path"])
    offset = int(params.get("offset", 0))
    max_bytes = min(int(params.get("max_bytes", 65536)), MAX_READ_BYTES)
    encoding = params.get("encoding", "utf8")
    if not stat.S_ISREG(target.stat().st_mode):
        raise ValueError("Only regular files may be read.")
    fd = _open_read_nofollow(checkout, target)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Only regular files may be read.")
        stream.seek(offset)
        data = stream.read(max_bytes + 1)
    more = len(data) > max_bytes
    data = data[:max_bytes]
    if encoding == "base64":
        rendered = base64.b64encode(data).decode("ascii")
    else:
        decoder = codecs.getincrementaldecoder("utf-8")()
        rendered = decoder.decode(data, final=not more)
        data = data[:len(data) - len(decoder.getstate()[0])]
        if more and not data:
            raise ValueError("Increase max_bytes or use base64 for this byte range.")
    return {
        "path": target.as_posix(),
        "encoding": encoding,
        "content": rendered,
        "next_offset": offset + len(data) if more else None,
    }


def _lines_at(checkout: Path, target: Path, start: int, count: int) -> dict:
    sha, content = _read_text(checkout, target)
    lines = re.findall(r"[^\n]*\n|[^\n]+$", content)
    if start > len(lines) + 1:
        raise ValueError(f"File has {len(lines)} lines; first line is 1.")
    page = []
    size = 0
    for line in lines[start - 1:start - 1 + count]:
        if size + len(line) > RESPONSE_LIMIT:
            if not page:
                raise ValueError("Line exceeds response limit; use read_file with byte offsets.")
            break
        page.append(line)
        size += len(line)
    following = start + len(page)
    return {
        "path": target.as_posix(),
        "sha256": sha,
        "start_line": start,
        "total_lines": len(lines),
        "text": "".join(page),
        "next_line": following if following <= len(lines) else None,
    }


def _op_read_lines(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    target = _resolve_in_checkout(checkout, params["path"])
    return _lines_at(checkout, target, int(params.get("start_line", 1)), int(params.get("max_lines", 100)))


def _op_read_batch(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    results = []
    for item in params["files"]:
        try:
            target = _resolve_in_checkout(checkout, item["path"])
            page = _lines_at(checkout, target, int(item.get("start_line", 1)), int(item.get("max_lines", 100)))
            results.append({"requested_path": item["path"], "ok": True, **page})
        except (OSError, ValueError, UnicodeError) as exc:
            results.append({"requested_path": item["path"], "ok": False, "error": str(exc)})
    return {"checkout": checkout.as_posix(), "results": results}


def _iter_project_files(checkout: Path, folder: Path, include_ignored: bool):
    if folder.is_file():
        yield folder
        return
    if not folder.is_dir():
        raise ValueError("Search scope must be an existing file or directory.")
    if not include_ignored and (checkout / ".git").exists() and shutil.which("git"):
        rel = folder.relative_to(checkout).as_posix()
        try:
            res = _run_git(
                checkout,
                ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", ":(literal)" + rel if rel != "." else "."],
                timeout=15,
            )
            if res.returncode == 0:
                names = sorted(set(v.decode("utf-8", "replace") for v in res.stdout.split(b"\x00") if v))
                for name in names:
                    yield checkout / name
                return
        except (OSError, subprocess.SubprocessError):
            pass
    for base, dirs, names in os.walk(folder, followlinks=False):
        base_path = Path(base)
        kept = []
        for d in sorted(dirs):
            if d.lower() == ".git":
                continue
            cand = base_path / d
            try:
                st = cand.lstat()
            except OSError:
                continue
            if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
                kept.append(d)
        dirs[:] = kept
        for n in sorted(names):
            if n.lower() == ".git":
                continue
            yield base_path / n


def _op_search_files(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    folder = _resolve_in_checkout(checkout, params.get("under", "."))
    mode = params.get("mode", "name")
    query = params["query"]
    glob_pat = params.get("glob", "*")
    case_sensitive = bool(params.get("case_sensitive", False))
    include_ignored = bool(params.get("include_ignored", False))
    offset = int(params.get("offset", 0))
    limit = int(params.get("limit", 40))
    use_regex = bool(params.get("regex", False))
    group_by_file = bool(params.get("group_by_file", False))

    flags = 0 if case_sensitive else re.IGNORECASE
    pattern = re.compile(query if use_regex else re.escape(query), flags)
    needle = query if case_sensitive else query.casefold()
    filt = glob_pat if case_sensitive else glob_pat.casefold()
    deadline = time.monotonic() + REGEX_SEARCH_TIMEOUT if use_regex else None
    skipped = 0

    def check_deadline():
        if deadline is not None and time.monotonic() > deadline:
            raise ValueError("Regex search timed out; narrow the pattern, under path, or glob.")

    def hits():
        nonlocal skipped
        for raw in _iter_project_files(checkout, folder, include_ignored):
            check_deadline()
            try:
                target = _resolve_in_checkout(checkout, raw.as_posix())
                if not stat.S_ISREG(target.lstat().st_mode):
                    continue
            except (OSError, ValueError):
                continue
            rel = target.relative_to(checkout).as_posix()
            name = rel if case_sensitive else rel.casefold()
            if not (fnmatch.fnmatchcase(name, filt) or fnmatch.fnmatchcase(name.rsplit("/", 1)[-1], filt)):
                continue
            if mode == "name":
                if use_regex:
                    if not pattern.search(rel):
                        continue
                elif not (needle in name or fnmatch.fnmatchcase(name, needle)
                          or fnmatch.fnmatchcase(name.rsplit("/", 1)[-1], needle)):
                    continue
                yield {"path": rel}
                continue
            try:
                fd = _open_read_nofollow(checkout, target)
                with os.fdopen(fd, "rb") as stream:
                    if os.fstat(stream.fileno()).st_size > MAX_SEARCH_FILE_BYTES:
                        skipped += 1
                        continue
                    head = stream.read(8192)
                    if b"\x00" in head:
                        skipped += 1
                        continue
                    data = head + stream.read(MAX_SEARCH_FILE_BYTES + 1 - len(head))
                if len(data) > MAX_SEARCH_FILE_BYTES:
                    skipped += 1
                    continue
                lines = data.decode("utf-8").splitlines()
                long_skipped = False
                if group_by_file:
                    count = 0
                    first_hit = None
                    for line_no, line in enumerate(lines, 1):
                        if line_no & 511 == 0:
                            check_deadline()
                        if use_regex and len(line) > MAX_REGEX_LINE_CHARS:
                            long_skipped = True
                            continue
                        m = pattern.search(line)
                        if m:
                            count += 1
                            if first_hit is None:
                                left = max(0, m.start() - 70)
                                first_hit = (line_no, m.start() + 1, line[left:left + 220])
                    if long_skipped:
                        skipped += 1
                    if count:
                        yield {
                            "path": rel,
                            "match_count": count,
                            "first_line": first_hit[0],
                            "first_column": first_hit[1],
                            "excerpt": first_hit[2],
                        }
                else:
                    for line_no, line in enumerate(lines, 1):
                        if line_no & 511 == 0:
                            check_deadline()
                        if use_regex and len(line) > MAX_REGEX_LINE_CHARS:
                            long_skipped = True
                            continue
                        m = pattern.search(line)
                        if m:
                            left = max(0, m.start() - 70)
                            yield {"path": rel, "line": line_no, "column": m.start() + 1, "excerpt": line[left:left + 220]}
                    if long_skipped:
                        skipped += 1
            except (OSError, UnicodeDecodeError):
                skipped += 1

    matches = []
    for i, hit in enumerate(hits()):
        if i >= offset:
            matches.append(hit)
            if len(matches) > limit:
                break
    return {
        "checkout": checkout.as_posix(),
        "mode": mode,
        "regex": use_regex,
        "group_by_file": group_by_file,
        "matches": matches[:limit],
        "next_offset": offset + limit if len(matches) > limit else None,
        "files_skipped_so_far": skipped,
        "includes_untracked": True,
        "includes_ignored": include_ignored,
    }


def _op_apply_patch(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    target = _resolve_in_checkout(checkout, params["path"])
    expected = params["expected_sha256"]
    edits = params["edits"]
    dry_run = bool(params.get("dry_run", False))
    return_diff = bool(params.get("return_diff", False))
    rel_label = target.relative_to(checkout).as_posix()
    notes = []
    with _WRITERS_LOCK:
        sha, before = _read_text(checkout, target)
        if sha != expected:
            raise ValueError(f"Stale sha256. Current sha256={sha}; re-read before editing.")
        after = _apply_edits(before, edits, notes=notes)
        data = after.encode("utf-8")
        if len(data) > MAX_FILE:
            raise ValueError("Result would exceed the 8 MiB project text limit.")
        if b"\x00" in data:
            raise ValueError("A text patch cannot contain NUL bytes.")
        changed = before != after
        include_diff = bool(dry_run or return_diff)
        diff = _unified(before, after, rel_label) if include_diff else ""
        if changed and not dry_run:
            if _read_text(checkout, target)[0] != sha:
                raise ValueError("File changed while staging this edit; nothing was written.")
            _write_atomic(target, data, overwrite=True)
    result = {
        "path": target.as_posix(),
        "before_sha256": sha,
        "after_sha256": hashlib.sha256(data).hexdigest(),
        "changed": changed,
        "written": changed and not dry_run,
    }
    if include_diff:
        result["diff"] = diff[:RESPONSE_LIMIT]
        result["diff_truncated"] = len(diff) > RESPONSE_LIMIT
    if notes:
        result["notes"] = notes
    return result


def _op_patch_batch(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    files = params["files"]
    dry_run = bool(params.get("dry_run", False))
    return_diff = bool(params.get("return_diff", False))
    include_diff = bool(dry_run or return_diff)
    with _WRITERS_LOCK:
        plans = []
        errors = []
        seen = set()
        for item in files:
            try:
                target = _resolve_in_checkout(checkout, item["path"])
                if target in seen:
                    raise ValueError("Duplicate path in batch; each file may appear only once.")
                seen.add(target)
                sha, before = _read_text(checkout, target)
                if sha != item["expected_sha256"]:
                    raise ValueError(f"Stale sha256. Current sha256={sha}; re-read before editing.")
                notes = []
                after = _apply_edits(before, item["edits"], notes=notes)
                data = after.encode("utf-8")
                if len(data) > MAX_FILE:
                    raise ValueError("Result would exceed the 8 MiB project text limit.")
                if b"\x00" in data:
                    raise ValueError("A text patch cannot contain NUL bytes.")
                plans.append((target, before, after, sha, hashlib.sha256(data).hexdigest(), notes))
            except (OSError, ValueError) as exc:
                errors.append(f"{item['path']}: {exc}")
        if errors:
            raise ValueError("Batch patch validation failed; nothing was written:\n" + "\n".join(errors))
        diff = "".join(_unified(b, a, p.relative_to(checkout).as_posix()) for p, b, a, *_ in plans) if include_diff else ""
        written = False
        if not dry_run:
            published = []
            try:
                for target, before, after, sha, after_sha, _ in plans:
                    if before == after:
                        continue
                    if _read_text(checkout, target)[0] != sha:
                        raise ValueError("File changed while staging this edit.")
                    _write_atomic(target, after.encode("utf-8"), overwrite=True)
                    published.append((target, before, after_sha))
                    written = True
            except Exception as exc:
                for done_target, done_before, _ in reversed(published):
                    try:
                        _write_atomic(done_target, done_before.encode("utf-8"), overwrite=True)
                    except Exception:
                        pass
                raise ValueError(f"Batch patch failed and rolled back: {exc}") from exc
    result = {
        "checkout": checkout.as_posix(),
        "written": written,
        "files": [
            {
                "path": p.as_posix(),
                "before_sha256": b_sha,
                "after_sha256": a_sha,
                "changed": b != a,
                **({"notes": notes} if notes else {}),
            }
            for p, b, a, b_sha, a_sha, notes in plans
        ],
    }
    if include_diff:
        result["diff"] = diff[:RESPONSE_LIMIT]
        result["diff_truncated"] = len(diff) > RESPONSE_LIMIT
    return result


def _op_write_file(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    target = _resolve_in_checkout(checkout, params["path"])
    encoding = params.get("encoding", "utf8")
    overwrite = bool(params.get("overwrite", False))
    content = params["content"]
    data = content.encode("utf-8") if encoding == "utf8" else base64.b64decode(content, validate=True)
    with _WRITERS_LOCK:
        _, written = _write_atomic(target, data, overwrite=overwrite)
    return {"path": target.as_posix(), "bytes": written}


def _op_write_batch(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    files = params["files"]
    results = []
    with _WRITERS_LOCK:
        seen = set()
        targets = []
        for item in files:
            target = _resolve_in_checkout(checkout, item["path"])
            if target in seen:
                raise ValueError("Duplicate path in batch; each file may appear only once.")
            seen.add(target)
            targets.append(target)
        for target, item in zip(targets, files):
            info = {"requested_path": item["path"], "path": target.as_posix()}
            try:
                data = item["content"].encode("utf-8")
                if len(data) > WRITE_FILE_LIMIT:
                    raise ValueError("A file may contain at most 96 KiB of UTF-8 text.")
                if b"\x00" in data:
                    raise ValueError("A text file cannot contain NUL bytes.")
                existed, written = _write_atomic(target, data, overwrite=bool(item.get("overwrite", False)))
                results.append({**info, "ok": True, "bytes": written, "created": not existed, "overwritten": existed})
            except (OSError, ValueError) as exc:
                results.append({**info, "ok": False, "error": str(exc)})
    return {"checkout": checkout.as_posix(), "results": results}


def _op_preview(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    action = params["action"]
    args = params["args"]
    targets = [_resolve_in_checkout(checkout, p, allow_git=(action in ("git_read", "git_exec"))) for p in params["paths"]]
    stamps = [[p.as_posix(), _file_stamp(p)] for p in targets]
    diff = None
    if action == "apply_patch":
        sha, before = _read_text(checkout, targets[0])
        if sha != args["expected_sha256"]:
            raise ValueError(f"Stale sha256 (current sha256={sha}); re-read before editing.")
        after = _apply_edits(before, args["edits"])
        diff = _unified(before, after, targets[0].relative_to(checkout).as_posix())
    elif action == "write_file" and args.get("encoding") == "utf8":
        content = args["content"]
        if len(content) <= 96_000:
            before = _read_text(checkout, targets[0])[1] if targets[0].is_file() else ""
            diff = _unified(before, content, targets[0].relative_to(checkout).as_posix())
    elif action == "patch_project_files":
        parts = []
        for target, item in zip(targets, args["files"]):
            sha, before = _read_text(checkout, target)
            if sha != item["expected_sha256"]:
                raise ValueError(f"{item['path']}: Stale sha256 (current sha256={sha}).")
            after = _apply_edits(before, item["edits"])
            parts.append(_unified(before, after, item["path"]))
        diff = "".join(parts)
    elif action == "write_project_files":
        parts = []
        for target, item in zip(targets, args["files"]):
            before = _read_text(checkout, target)[1] if target.is_file() else ""
            parts.append(_unified(before, item["content"], item["path"]))
        diff = "".join(parts)
    if diff and len(diff) > 4800:
        diff = diff[:4760] + "\n...(diff truncated)"
    return {"signature": stamps, "diff": diff}


def _op_create_dir(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    folder = _resolve_in_checkout(checkout, params["path"])
    folder.mkdir(mode=0o700)
    return {"path": folder.as_posix()}


def _op_move_file(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    src = _resolve_in_checkout(checkout, params["source"])
    dst = _resolve_in_checkout(checkout, params["destination"])
    if src == checkout:
        raise PermissionError("Cannot move the checkout root.")
    if dst.exists() or dst.is_symlink():
        raise FileExistsError(f"Destination already exists: {dst}")
    if not (src.is_file() or src.is_dir()):
        raise ValueError("Only regular files or directories may be moved.")
    os.rename(src, dst)
    return {"path": dst.as_posix()}


def _op_delete_file(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    target = _resolve_in_checkout(checkout, params["path"])
    mode = params.get("mode", "preview")
    token = params.get("confirmation_token")
    st = target.lstat()
    if not stat.S_ISREG(st.st_mode):
        raise ValueError("Only one regular file can be trashed, not a directory or symlink.")
    with _TRASH_LOCK:
        now = time.monotonic()
        expired = [k for k, v in _TRASH_PENDING.items() if v[0] <= now]
        for k in expired:
            _TRASH_PENDING.pop(k, None)
        fd = _open_read_nofollow(checkout, target)
        with os.fdopen(fd, "rb") as stream:
            fst = os.fstat(stream.fileno())
            if fst.st_size > 256 * 1024 * 1024:
                raise ValueError("The single-file Trash limit is 256 MiB.")
            sig = _file_stamp(target)
            h = hashlib.sha256()
            while chunk := stream.read(256 * 1024):
                h.update(chunk)
            digest = h.hexdigest()
        info = {"path": target.as_posix(), "bytes": fst.st_size, "sha256": digest}
        if mode == "preview":
            if token:
                raise ValueError("Only pass confirmation_token for the trash action.")
            key = secrets.token_urlsafe(16)
            _TRASH_PENDING[key] = (now + 180, checkout.as_posix(), target.as_posix(), sig, digest)
            return {
                **info,
                "state": "awaiting_confirmation",
                "confirmation_token": key,
                "expires_in_seconds": 180,
                "instruction": "Show the exact remote path; only trash after the user confirms this file.",
            }
        rec = _TRASH_PENDING.pop(token, None)
        if not rec or rec[1:5] != (checkout.as_posix(), target.as_posix(), sig, digest):
            raise ValueError("No matching current preview: expired, reused, wrong file or file changed.")
        trash_dir = _state_root() / "trash" / uuid.uuid4().hex
        trash_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        dest = trash_dir / target.name
        shutil.move(str(target), str(dest))
        (trash_dir / ".meta.json").write_text(
            json.dumps({"original_path": target.as_posix(), "trashed_at": time.time(), "sha256": digest}, indent=2),
            encoding="utf-8",
        )
        return {
            **info,
            "state": "trashed",
            "trash_path": dest.as_posix(),
            "recovery": f"Restore from remote recoverable trash at {dest.as_posix()}.",
        }


def _op_git_remotes(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    res = _run_git(checkout, ["remote"], timeout=10)
    if res.returncode != 0:
        return {"remotes": []}
    remotes = [line.strip() for line in res.stdout.decode("utf-8", "replace").splitlines() if line.strip()]
    return {"remotes": remotes}


def _op_git_run(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    repo_dir = _resolve_in_checkout(checkout, params.get("repo_path", "."), allow_git=False)
    if not repo_dir.is_dir():
        raise FileNotFoundError(f"Repository directory does not exist: {repo_dir}")
    cmd_args = list(params["cmd_args"])
    timeout = float(params.get("timeout_seconds", 15.0))
    limit = int(params.get("output_limit", 16000))

    def _trunc(text: str) -> str:
        if len(text) <= limit:
            return text
        return text[:limit] + f"\n...(truncated {len(text) - limit} chars)..."

    try:
        proc = _run_git(repo_dir, cmd_args, timeout=timeout)
        return {
            "repo_path": repo_dir.as_posix(),
            "command": ["git", *cmd_args],
            "exit_code": proc.returncode,
            "timed_out": False,
            "stdout": _trunc(proc.stdout.decode("utf-8", "replace")),
            "stderr": _trunc(proc.stderr.decode("utf-8", "replace")),
        }
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", "replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return {
            "repo_path": repo_dir.as_posix(),
            "command": ["git", *cmd_args],
            "exit_code": None,
            "timed_out": True,
            "stdout": _trunc(out),
            "stderr": _trunc(err),
        }


def _runs_dir() -> Path:
    d = _state_root() / "runs"
    d.mkdir(mode=0o700, parents=True, exist_ok=True)
    return d


def _pid_alive(pid: int) -> bool:
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _kill_process_tree(pid: int, sig: int) -> None:
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
            return
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        return
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass


class _RemoteJob:
    def __init__(self, job_id: str, project: str, cwd: str, proc: subprocess.Popen, job_dir: Path):
        self.id = job_id
        self.project = project
        self.cwd = cwd
        self.proc = proc
        self.job_dir = job_dir
        self.started = time.time()
        self.finished = None
        self.exit_code = None
        self.stop_reason = None
        self.stdout_path = job_dir / "stdout.log"
        self.stderr_path = job_dir / "stderr.log"
        self.meta_path = job_dir / "meta.json"
        self.stdout_pos = 0
        self.stderr_pos = 0
        self.done = threading.Event()
        self._write_meta()
        self._thread = threading.Thread(target=self._watch, daemon=True)
        self._thread.start()

    def _write_meta(self):
        state = "running"
        if self.finished is not None:
            state = self.stop_reason or ("succeeded" if self.exit_code == 0 else "failed")
        payload = {
            "job_id": self.id,
            "project": self.project,
            "cwd": self.cwd,
            "pid": self.proc.pid,
            "started": self.started,
            "finished": self.finished,
            "exit_code": self.exit_code,
            "state": state,
        }
        tmp = self.meta_path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(tmp, self.meta_path)

    def _watch(self):
        try:
            rc = self.proc.wait()
            self.exit_code = rc
        finally:
            self.finished = time.time()
            try:
                self._write_meta()
            except OSError:
                pass
            finally:
                self.done.set()

    def _read_stream(self, path: Path, pos: int, tail_bytes: int, incremental: bool) -> tuple[str, int]:
        try:
            with path.open("rb") as f:
                size = f.seek(0, os.SEEK_END)
                if incremental:
                    if size <= pos:
                        return "", size
                    start = max(pos, size - tail_bytes)
                    f.seek(start)
                    return f.read(size - start).decode("utf-8", "replace"), size
                start = max(0, size - tail_bytes)
                f.seek(start)
                return f.read(size - start).decode("utf-8", "replace"), size
        except FileNotFoundError:
            return "", pos

    def snapshot(self, tail_bytes: int = 8000, *, incremental: bool = False) -> dict:
        state = "running"
        if self.done.is_set():
            state = self.stop_reason or ("succeeded" if self.exit_code == 0 else "failed")
        out, self.stdout_pos = self._read_stream(self.stdout_path, self.stdout_pos, tail_bytes, incremental)
        err, self.stderr_pos = self._read_stream(self.stderr_path, self.stderr_pos, tail_bytes, incremental)
        elapsed = round((self.finished or time.time()) - self.started, 3)
        return {
            "job_id": self.id,
            "project": self.project,
            "cwd": self.cwd,
            "state": state,
            "exit_code": self.exit_code if self.done.is_set() else None,
            "stdout_tail": out,
            "stderr_tail": err,
            "elapsed_seconds": max(0.0, elapsed),
        }

    def stop(self, reason: str = "cancelled") -> dict:
        if not self.done.is_set():
            if self.stop_reason is None:
                self.stop_reason = reason
            _kill_process_tree(self.proc.pid, signal.SIGTERM)
            if not self.done.wait(timeout=1.5):
                _kill_process_tree(self.proc.pid, getattr(signal, "SIGKILL", signal.SIGTERM))
                self.done.wait(timeout=3.0)
        return self.snapshot(8000, incremental=False)


def _op_cmd_start(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    cwd = _resolve_in_checkout(checkout, params.get("cwd", "."))
    if not cwd.is_dir():
        raise NotADirectoryError(f"Command working directory does not exist: {cwd}")
    command = params["command"]
    if not isinstance(command, str) or not command.strip() or "\x00" in command:
        raise ValueError("Provide a non-empty shell command without NUL characters.")
    project = str(params.get("project") or "ssh")
    timeout = min(max(0.1, float(params.get("timeout_seconds", 20.0))), 20.0)
    background = bool(params.get("background", False))
    with _JOBS_LOCK:
        active = sum(1 for j in _JOBS.values() if not j.done.is_set())
        if active >= MAX_ACTIVE_CMDS:
            raise ValueError("Too many remote commands are running. Stop a job and retry.")
        job_id = uuid.uuid4().hex
        job_dir = _runs_dir() / job_id
        job_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        out_f = (job_dir / "stdout.log").open("wb")
        err_f = (job_dir / "stderr.log").open("wb")
        try:
            if os.name == "nt":
                argv = [sys.executable, "-c", "import subprocess, sys; sys.exit(subprocess.call(sys.argv[1], shell=True))", command]
                kwargs = {}
            else:
                shell = "/bin/bash" if (os.path.isfile("/bin/bash") and os.access("/bin/bash", os.X_OK)) else "/bin/sh"
                argv = [shell, "-c", command]
                kwargs = {"start_new_session": True}
            proc = subprocess.Popen(
                argv,
                cwd=str(cwd),
                stdin=subprocess.DEVNULL,
                stdout=out_f,
                stderr=err_f,
                **kwargs,
            )
        finally:
            out_f.close()
            err_f.close()
        job = _RemoteJob(job_id, project, cwd.as_posix(), proc, job_dir)
        _JOBS[job_id] = job
    if not background:
        job.done.wait(timeout=timeout)
    return job.snapshot(8000, incremental=False)


def _op_cmd_status(params: dict) -> dict:
    job_id = str(params["job_id"])
    tail_bytes = min(max(1, int(params.get("tail_bytes", 8000))), LOG_LIMIT)
    wait_seconds = min(max(0.0, float(params.get("wait_seconds", 0.0))), 35.0)
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
    if job is not None:
        if wait_seconds > 0 and not job.done.is_set():
            job.done.wait(timeout=wait_seconds)
        return job.snapshot(tail_bytes, incremental=True)
    # Re-attach persisted job metadata if worker restarted after transient SSH drop.
    if not re.fullmatch(r"[0-9a-f]{32}", job_id):
        raise ValueError("Unknown remote command job_id.")
    job_dir = _runs_dir() / job_id
    meta_path = job_dir / "meta.json"
    if not meta_path.is_file():
        raise ValueError("Unknown remote command job_id.")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    state = meta.get("state", "failed")
    if state == "running" and not _pid_alive(meta.get("pid")):
        state = "interrupted"
    def _tail(p: Path) -> str:
        if not p.is_file():
            return ""
        with p.open("rb") as f:
            size = f.seek(0, os.SEEK_END)
            f.seek(max(0, size - tail_bytes))
            return f.read(tail_bytes).decode("utf-8", "replace")
    elapsed = round((meta.get("finished") or time.time()) - meta.get("started", time.time()), 3)
    return {
        "job_id": job_id,
        "project": meta.get("project", ""),
        "cwd": meta.get("cwd", ""),
        "state": state,
        "exit_code": meta.get("exit_code"),
        "stdout_tail": _tail(job_dir / "stdout.log"),
        "stderr_tail": _tail(job_dir / "stderr.log"),
        "elapsed_seconds": max(0.0, elapsed),
    }


def _op_cmd_stop(params: dict) -> dict:
    job_id = str(params["job_id"])
    reason = str(params.get("reason") or "cancelled")
    with _JOBS_LOCK:
        job = _JOBS.get(job_id)
    if job is not None:
        return job.stop(reason=reason)
    if not re.fullmatch(r"[0-9a-f]{32}", job_id):
        raise ValueError("Unknown remote command job_id.")
    meta_path = _runs_dir() / job_id / "meta.json"
    if not meta_path.is_file():
        raise ValueError("Unknown remote command job_id.")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    if meta.get("pid") and _pid_alive(meta["pid"]):
        _kill_process_tree(meta["pid"], signal.SIGTERM)
    return _op_cmd_status({"job_id": job_id, "tail_bytes": 8000, "wait_seconds": 0})


def _op_read_media_info(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    target = _resolve_in_checkout(checkout, params["path"])
    kind = params["kind"]
    max_bytes = int(params["max_bytes"])
    if not stat.S_ISREG(target.stat().st_mode):
        raise ValueError(f"Only regular {kind} files may be read.")
    fd = _open_read_nofollow(checkout, target)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if info.st_size <= 0:
            raise ValueError(f"Empty {kind} file.")
        if info.st_size > max_bytes:
            raise ValueError(f"{kind.capitalize()} exceeds the byte limit.")
        header = stream.read(4096)
    return {
        "path": target.as_posix(),
        "filename": target.name,
        "bytes": int(info.st_size),
        "header_b64": base64.b64encode(header).decode("ascii"),
    }


def _op_read_media_chunk(params: dict) -> dict:
    checkout = _resolve_checkout(params["checkout"])
    target = _resolve_in_checkout(checkout, params["path"])
    offset = int(params.get("offset", 0))
    size = min(int(params.get("size", 256 * 1024)), 512 * 1024)
    fd = _open_read_nofollow(checkout, target)
    with os.fdopen(fd, "rb") as stream:
        stream.seek(offset)
        chunk = stream.read(size)
    return {
        "offset": offset,
        "bytes": len(chunk),
        "data_b64": base64.b64encode(chunk).decode("ascii"),
        "eof": len(chunk) < size,
    }


_HANDLERS = {
    "ping": _op_ping,
    "probe": _op_probe,
    "describe": _op_describe,
    "instructions": _op_instructions,
    "stat": _op_stat,
    "list_dir": _op_list_dir,
    "read_file": _op_read_file,
    "read_lines": _op_read_lines,
    "read_batch": _op_read_batch,
    "search_files": _op_search_files,
    "preview": _op_preview,
    "apply_patch": _op_apply_patch,
    "patch_batch": _op_patch_batch,
    "write_file": _op_write_file,
    "write_batch": _op_write_batch,
    "create_dir": _op_create_dir,
    "move_file": _op_move_file,
    "delete_file": _op_delete_file,
    "git_remotes": _op_git_remotes,
    "git_run": _op_git_run,
    "cmd_start": _op_cmd_start,
    "cmd_status": _op_cmd_status,
    "cmd_stop": _op_cmd_stop,
    "read_media_info": _op_read_media_info,
    "read_media_chunk": _op_read_media_chunk,
}

_WRITE_LOCK = threading.Lock()


def _send(payload: dict) -> None:
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
    with _WRITE_LOCK:
        sys.stdout.write(line)
        sys.stdout.flush()


def _handle_request(req: dict) -> None:
    req_id = req.get("id")
    op = req.get("op")
    params = req.get("params") or {}
    handler = _HANDLERS.get(op)
    if handler is None:
        _send({"id": req_id, "ok": False, "error": {"type": "ValueError", "message": f"Unknown remote op: {op}"}})
        return
    try:
        result = handler(params)
        _send({"id": req_id, "ok": True, "result": result})
    except Exception as exc:
        _send({
            "id": req_id,
            "ok": False,
            "error": {"type": type(exc).__name__, "message": str(exc)},
        })


def main() -> None:
    _send({"event": "ready", "protocol": 1})
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError as exc:
            _send({"id": None, "ok": False, "error": {"type": "ValueError", "message": f"Invalid JSON: {exc}"}})
            continue
        if not isinstance(req, dict):
            continue
        if req.get("op") == "shutdown":
            _send({"id": req.get("id"), "ok": True, "result": {"bye": True}})
            break
        threading.Thread(target=_handle_request, args=(req,), daemon=True).start()


if __name__ == "__main__":
    main()
