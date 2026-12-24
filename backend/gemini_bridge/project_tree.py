import asyncio
import codecs
import fnmatch
import os
import re
import stat
import subprocess
import time
from contextlib import contextmanager
from pathlib import Path
from itertools import chain
from typing import Annotated, Literal

from mcp.types import ToolAnnotations
from pydantic import Field
from pathspec import GitIgnoreSpec
from .files import excluded, git_exclusions
from .project_registry import git
from .platform_files import pin_parents, open_read, validate_windows_path


def checked_path(projects, checkout, value):
    if os.name == "nt":
        validate_windows_path(value)
    given = checkout / value
    if ".." in given.parts or not given.is_relative_to(checkout):
        raise PermissionError("Path must be inside the selected checkout.")
    canonical = projects.path(checkout, str(given))
    if canonical != given:
        raise PermissionError("Symlinks are not allowed for this operation.")
    return canonical


@contextmanager
def regular_at(checkout, path):
    parts = path.relative_to(checkout).parts
    if not parts or any(s.casefold()==".git" for s in parts) or ".." in parts:
        raise PermissionError("Expected a project file, not a directory or Git metadata.")
    if os.name == "nt":
        with pin_parents(path), os.fdopen(open_read(path), "rb") as stream:
            yield stream, None
        return
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(checkout, flags)
    try:
        for component in parts[:-1]:
            nxt = os.open(component, flags, dir_fd=parent)
            os.close(parent)
            parent = nxt
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("Only regular files are supported.")
            yield stream, parent
    finally:
        os.close(parent)


def filesystem_files(projects, checkout, folder, include_ignored):
    # Walk from the checkout so a scoped search inherits parent .gitignore files.
    # Keep only the branch leading to the requested folder before reaching it.
    start = folder if include_ignored else checkout
    rules_by_directory = {start: ()}
    for base, dirs, names in os.walk(start, followlinks=False):
        base = Path(base)
        rules = rules_by_directory.pop(base)
        try:
            checked_path(projects, checkout, base)
        except (PermissionError, FileNotFoundError):
            dirs.clear()
            continue
        ignore_file = base / ".gitignore"
        if not include_ignored and ".gitignore" in names:
            try:
                if stat.S_ISREG(ignore_file.lstat().st_mode):
                    with regular_at(checkout, ignore_file) as (stream, _):
                        first = stream.readline().removeprefix(codecs.BOM_UTF8)
                        lines = (os.fsdecode(line) for line in chain((first,), stream))
                        spec = GitIgnoreSpec.from_lines(lines)
                    rules += ((base, spec),)
            except FileNotFoundError:
                pass

        def ignored(path, directory=False):
            for origin, spec in reversed(rules):
                rel = path.relative_to(origin).as_posix() + ("/" if directory else "")
                match = spec.check_file(rel).include
                if match is not None:
                    return match
            return False

        kept = []
        for name in sorted(dirs):
            path = base / name
            if name.casefold() == ".git" or excluded(path) or not (path.is_relative_to(folder) or folder.is_relative_to(path)):
                continue
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
                continue
            if not ignored(path, directory=True):
                kept.append(name)
                rules_by_directory[path] = rules
        dirs[:] = kept
        if base.is_relative_to(folder):
            for name in sorted(names):
                if name.casefold() != ".git" and not ignored(base / name):
                    yield base / name


def files_under(projects, checkout, folder, ignored=False):
    if folder.is_file():
        if ".git" not in (part.casefold() for part in folder.relative_to(checkout).parts):
            yield folder
        return
    if not folder.is_dir():
        raise ValueError("Search scope must be an existing file or directory.")
    if not ignored:
        rel = folder.relative_to(checkout).as_posix()
        try:
            entries = git(checkout, "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--",
                          ":(literal)" + rel if rel != "." else ".", *git_exclusions(checkout))
        except FileNotFoundError:
            pass
        except subprocess.CalledProcessError as exc:
            if not exc.stderr.startswith(b"fatal: not a git repository"):
                raise
        else:
            for name in sorted(set(os.fsdecode(v) for v in entries.split(b"\0") if v)):
                yield checkout / name
            return
    yield from filesystem_files(projects, checkout, folder, ignored)


REGEX_SEARCH_TIMEOUT = 5.0
MAX_REGEX_LINE_CHARS = 32_768


def _read_quantifier(pattern: str, idx: int) -> tuple[bool, int]:
    """Check whether pattern[idx:] begins with a quantifier; return (is_repeating, next_idx)."""
    n = len(pattern)
    if idx >= n:
        return False, idx
    ch = pattern[idx]
    if ch in ("*", "+"):
        end = idx + 1
        if end < n and pattern[end] in ("?", "+"):
            end += 1
        return True, end
    if ch == "?":
        end = idx + 1
        if end < n and pattern[end] in ("?", "+"):
            end += 1
        return False, end
    if ch == "{":
        m = re.match(r"\{(\d*)(?:,(\d*))?\}", pattern[idx:])
        if m and (m.group(1) or m.group(2)):
            low = int(m.group(1)) if m.group(1) else 0
            comma = "," in m.group(0)
            high_str = m.group(2)
            end = idx + m.end()
            if end < n and pattern[end] in ("?", "+"):
                end += 1
            if comma:
                repeating = high_str is None or high_str == "" or int(high_str) > 1
            else:
                repeating = low > 1
            return repeating, end
    return False, idx


def _has_nested_quantifier(pattern: str) -> bool:
    """Reject nested repeating quantifiers and adjacent unbounded dot-wildcards to prevent ReDoS."""
    frames = [False]
    i = 0
    n = len(pattern)
    prev_unbounded_dot = False
    while i < n:
        ch = pattern[i]
        if ch == "\\":
            i += 2
            repeating, i = _read_quantifier(pattern, i)
            if repeating:
                frames[-1] = True
            prev_unbounded_dot = False
            continue
        if ch == "[":
            i += 1
            if i < n and pattern[i] == "^":
                i += 1
            if i < n and pattern[i] == "]":
                i += 1
            while i < n and pattern[i] != "]":
                if pattern[i] == "\\":
                    i += 2
                else:
                    i += 1
            if i < n:
                i += 1
            repeating, i = _read_quantifier(pattern, i)
            if repeating:
                frames[-1] = True
            prev_unbounded_dot = False
            continue
        if ch == "(":
            if i + 2 < n and pattern[i + 1:i + 3] == "?#":
                close = pattern.find(")", i + 3)
                i = n if close == -1 else close + 1
                continue
            frames.append(False)
            i += 1
            if i < n and pattern[i] == "?":
                i += 1
                if i < n and pattern[i] == "P":
                    if i + 1 < n and pattern[i + 1] == "<":
                        end_name = pattern.find(">", i + 2)
                        i = n if end_name == -1 else end_name + 1
                    elif i + 1 < n and pattern[i + 1] == "=":
                        end_name = pattern.find(")", i + 2)
                        if end_name != -1:
                            i = end_name
                elif i < n and pattern[i] in (":", "=", "!"):
                    i += 1
                elif i + 1 < n and pattern[i:i + 2] in ("<=", "<!"):
                    i += 2
            prev_unbounded_dot = False
            continue
        if ch == ")":
            inner_repeat = frames.pop() if len(frames) > 1 else False
            i += 1
            repeating, i = _read_quantifier(pattern, i)
            if repeating and inner_repeat:
                return True
            if repeating or inner_repeat:
                frames[-1] = True
            prev_unbounded_dot = False
            continue
        i += 1
        repeating, next_i = _read_quantifier(pattern, i)
        if repeating:
            frames[-1] = True
        is_unbounded_dot = ch == "." and repeating
        if is_unbounded_dot and prev_unbounded_dot:
            return True
        prev_unbounded_dot = is_unbounded_dot
        i = next_i
    return False


def _compile_search_pattern(query: str, *, regex: bool, case_sensitive: bool) -> re.Pattern:
    flags = 0 if case_sensitive else re.IGNORECASE
    if not regex:
        return re.compile(re.escape(query), flags)
    if _has_nested_quantifier(query):
        raise ValueError(
            "Invalid regular expression: nested quantifiers or adjacent wildcard loops are not allowed."
        )
    try:
        return re.compile(query, flags)
    except re.error as exc:
        raise ValueError(f"Invalid regular expression: {exc}") from exc


def search(projects, project, worktree, mode, query, under, glob, case_sensitive, include_ignored, offset, limit,
           regex=False, group_by_file=False):
    ssh_match = projects.ssh_spec(project)
    if ssh_match is not None:
        if worktree is not None:
            raise ValueError("Linked worktree override is not supported for SSH workspaces.")
        _compile_search_pattern(query, regex=regex, case_sensitive=case_sensitive)
        _, spec = ssh_match
        return projects.ssh.call(
            spec,
            "search_files",
            {
                "mode": mode,
                "query": query,
                "under": under,
                "glob": glob,
                "case_sensitive": case_sensitive,
                "include_ignored": include_ignored,
                "offset": offset,
                "limit": limit,
                "regex": regex,
                "group_by_file": group_by_file,
            },
            timeout=25.0,
            retry_on_disconnect=True,
        )
    _, _, checkout = projects.select(project, worktree)
    folder = checked_path(projects, checkout, under)
    needle = query if case_sensitive else query.casefold()
    filt = glob if case_sensitive else glob.casefold()
    pattern = _compile_search_pattern(query, regex=regex, case_sensitive=case_sensitive)
    deadline = time.monotonic() + REGEX_SEARCH_TIMEOUT if regex else None
    skipped = 0

    def check_deadline():
        if deadline is not None and time.monotonic() > deadline:
            raise ValueError("Regex search timed out; narrow the pattern, under path, or glob.")

    def hits():
        nonlocal skipped
        for raw in files_under(projects, checkout, folder, include_ignored):
            check_deadline()
            if excluded(raw):
                continue
            rel = raw.relative_to(checkout).as_posix()
            name = rel if case_sensitive else rel.casefold()
            if not (fnmatch.fnmatchcase(name, filt) or fnmatch.fnmatchcase(name.rsplit("/", 1)[-1], filt)):
                continue
            if mode == "name":
                if regex:
                    if not pattern.search(rel):
                        continue
                elif not (needle in name or fnmatch.fnmatchcase(name, needle)
                          or fnmatch.fnmatchcase(name.rsplit("/", 1)[-1], needle)):
                    continue
            try:
                path = checked_path(projects, checkout, raw)
                if not path.is_file():
                    continue
                if mode == "name":
                    yield {"path": rel}
                    continue
                with regular_at(checkout, path) as (stream, _):
                    if os.fstat(stream.fileno()).st_size > 4 * 1024 * 1024:
                        skipped += 1
                        continue
                    head = stream.read(8192)
                    if b"\x00" in head:
                        skipped += 1
                        continue
                    data = head + stream.read(4 * 1024 * 1024 + 1 - len(head))
                if len(data) > 4 * 1024 * 1024:
                    skipped += 1
                    continue
                lines = data.decode("utf-8").splitlines()
                long_line_skipped = False
                if group_by_file:
                    count = 0
                    first_hit = None
                    for line_no, line in enumerate(lines, 1):
                        if line_no & 511 == 0:
                            check_deadline()
                        if regex and len(line) > MAX_REGEX_LINE_CHARS:
                            long_line_skipped = True
                            continue
                        if hit := pattern.search(line):
                            count += 1
                            if first_hit is None:
                                left = max(0, hit.start() - 70)
                                first_hit = (line_no, hit.start() + 1, line[left:left + 220])
                    if long_line_skipped:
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
                        if regex and len(line) > MAX_REGEX_LINE_CHARS:
                            long_line_skipped = True
                            continue
                        if hit := pattern.search(line):
                            left = max(0, hit.start() - 70)
                            yield {"path": rel, "line": line_no, "column": hit.start() + 1,
                                   "excerpt": line[left:left + 220]}
                    if long_line_skipped:
                        skipped += 1
            except (OSError, UnicodeDecodeError):
                skipped += 1
    matches = []
    for i, hit in enumerate(hits()):
        if i >= offset:
            matches.append(hit)
            if len(matches) > limit:
                break
    return {"checkout": str(checkout), "mode": mode, "regex": regex, "group_by_file": group_by_file,
            "matches": matches[:limit],
            "next_offset": offset + limit if len(matches) > limit else None, "files_skipped_so_far": skipped,
            "includes_untracked": True, "includes_ignored": include_ignored}


def add_search(mcp, projects):
    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def search_files(query: Annotated[str, Field(min_length=1, max_length=512)],
                           mode: Literal["name", "text"] = "name", under: str = ".", glob: str = "*",
                           case_sensitive: bool = False, include_ignored: bool = False,
                           offset: Annotated[int, Field(ge=0)] = 0, limit: Annotated[int, Field(ge=1, le=120)] = 40,
                           project: str | None = None, worktree: str | None = None,
                           regex: bool = False, group_by_file: bool = False) -> dict:
        """Search files or code text in a local project checkout including untracked files (在本机项目/本地代码里按文件名或关键词搜索，优先于云端工作区). Name mode matches substring, glob, or regex (when regex=true); text mode finds literal or regex UTF-8 lines up to 4 MiB/file. Set group_by_file=true in text mode to aggregate one summary per matching file (path, match_count, first_line, first_column, excerpt). Filter by under (directory or single file path) and glob. Without Git or outside a repository, walks the project using local .gitignore rules. Set include_ignored=true to also scan ignored outputs. Never follows symlinks."""
        return await asyncio.to_thread(
            search, projects, project, worktree, mode, query, under, glob,
            case_sensitive, include_ignored, offset, limit, regex, group_by_file,
        )
