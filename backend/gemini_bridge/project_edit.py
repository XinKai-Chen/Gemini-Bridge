import asyncio
import bisect
import difflib
import hashlib
import os
import re
import stat
import tempfile
import threading
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Any

from mcp.types import ToolAnnotations
from pydantic import AfterValidator, BaseModel, Field

from .platform_files import open_read, set_file_mode, pin_parents
from .files import before_publish, commit_temp_file, prepare_write_target, write_bytes_atomic


MAX_FILE = 8 * 1024 * 1024
RESPONSE_LIMIT = 48_000
WRITE_FILE_LIMIT = 96 * 1024
WRITE_BATCH_LIMIT = 256 * 1024
_writers = threading.Lock()


def read_text(path):
    fd = open_read(path)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Only regular UTF-8 text files are supported.")
        raw = stream.read(MAX_FILE + 1)
    if len(raw) > MAX_FILE or b"\x00" in raw:
        raise ValueError("Use read_file for binary files or files above 8 MiB.")
    return hashlib.sha256(raw).hexdigest(), raw.decode("utf-8")


class Edit(BaseModel, extra="forbid"):
    old_text: Annotated[str, Field(min_length=1, max_length=96_000)]
    new_text: Annotated[str, Field(max_length=96_000)]
    start_line: Annotated[int | None, Field(ge=1)] = None


class FilePage(BaseModel, extra="forbid"):
    path: str
    start_line: Annotated[int, Field(ge=1)] = 1
    max_lines: Annotated[int, Field(ge=1, le=400)] = 100


class PatchFile(BaseModel, extra="forbid"):
    path: str
    expected_sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    edits: Annotated[list[Edit], Field(min_length=1, max_length=12)]


class WriteFile(BaseModel, extra="forbid"):
    path: str
    content: str
    overwrite: bool = False


def _limit_batch_edits(files):
    if sum(len(item.edits) for item in files) > 36:
        raise ValueError("A patch batch may contain at most 36 edits.")
    return files


def _limit_batch_bytes(files):
    if sum(len(item.content.encode("utf-8")) for item in files) > WRITE_BATCH_LIMIT:
        raise ValueError("A write batch may contain at most 256 KiB of UTF-8 text.")
    return files


def batch_paths(projects, checkout, values):
    paths = [projects.path(checkout, value) for value in values]
    if len(set(paths)) != len(paths):
        raise ValueError("Duplicate path in batch; each file may appear only once.")
    return paths


def lines_at(path, start, count):
    sha, content = read_text(path)
    # Source-file line numbers use LF/CRLF, not Unicode paragraph separators.
    lines = re.findall(r"[^\n]*\n|[^\n]+$", content)
    if start > len(lines) + 1:
        raise ValueError(f"File has {len(lines)} lines; first line is 1.")
    page = []
    size = 0
    for line in lines[start-1:start-1+count]:
        if size + len(line) > RESPONSE_LIMIT:
            if not page:
                raise ValueError("Line exceeds response limit; use read_file with byte offsets.")
            break
        page.append(line)
        size += len(line)
    following = start + len(page)
    return {"path": str(path), "sha256": sha, "start_line": start, "total_lines": len(lines),
            "text": "".join(page), "next_line": following if following <= len(lines) else None}


def _trailing_ws_pattern(needle):
    if not needle.strip():
        return None
    parts = needle.split("\n")
    pieces = []
    for idx, part in enumerate(parts):
        trimmed = part.rstrip(" \t")
        if idx < len(parts) - 1:
            pieces.append(re.escape(trimmed) + r"[ \t]*\r?\n")
        elif trimmed:
            # Only tolerate trailing horizontal whitespace on the last line at a line boundary.
            pieces.append(re.escape(trimmed) + r"[ \t]*(?=\r?\n|$)")
        elif part:
            pieces.append(r"[ \t]*(?=\r?\n|$)")
    return re.compile("".join(pieces))


def _match_line_numbers(pattern, original, offsets, beg=0, end=None, *, limit=5):
    found = []
    pos = beg
    while len(found) < limit:
        hit = pattern.search(original, pos)
        if not hit or (end is not None and hit.start() >= end):
            break
        line_no = bisect.bisect_right(offsets, hit.start())
        if not found or found[-1] != line_no:
            found.append(line_no)
        pos = hit.start() + 1
    return found


def _format_line_snippet(lines, start_idx, end_idx, *, max_lines=6, max_chars=400):
    end_idx = min(len(lines), start_idx + max_lines, end_idx)
    rendered = []
    total = 0
    for idx in range(start_idx, end_idx):
        text = lines[idx].rstrip("\r\n")
        if len(text) > 120:
            text = text[:117] + "..."
        row = f"  {idx + 1} | {text}"
        if rendered and total + len(row) + 1 > max_chars:
            break
        rendered.append(row)
        total += len(row) + 1
    if not rendered:
        return ""
    first_no = start_idx + 1
    last_no = start_idx + len(rendered)
    span = f"L{first_no}" if first_no == last_no else f"L{first_no}-L{last_no}"
    return f" Closest lines ({span}):\n" + "\n".join(rendered)


def _leading_ws(line):
    return line[:len(line) - len(line.lstrip(" \t"))]


def _find_indented_block_matches(original, offsets, needle, start_line=None, *, limit=None):
    if not needle.strip():
        return []
    has_trailing_nl = needle.endswith("\n")
    needle_lines = (needle[:-1] if has_trailing_nl else needle).split("\n")
    win = len(needle_lines)
    if win == 0:
        return []
    lines = re.findall(r"[^\n]*\n|[^\n]+$", original)
    if win > len(lines):
        return []

    needle_specs = [(ln.strip(" \t"), _leading_ws(ln)) for ln in needle_lines]
    needle_indents = [ws for core, ws in needle_specs if core]
    if not needle_indents:
        return []
    needle_base = min(needle_indents, key=len)
    if any(not ws.startswith(needle_base) for ws in needle_indents):
        return []
    needle_rel = [ws[len(needle_base):] for ws in needle_indents]

    if start_line is not None:
        if start_line < 1 or start_line - 1 > len(lines) - win:
            return []
        idx_range = (start_line - 1,)
    else:
        idx_range = range(0, len(lines) - win + 1)

    found = []
    for idx in idx_range:
        last_idx = idx + win - 1
        if has_trailing_nl and not lines[last_idx].endswith("\n"):
            continue
        cand_indents = []
        matched = True
        for k, (needle_core, _) in enumerate(needle_specs):
            cand_no_nl = lines[idx + k].rstrip("\r\n")
            cand_core = cand_no_nl.strip(" \t")
            if not needle_core:
                if cand_core:
                    matched = False
                    break
            else:
                if cand_core != needle_core:
                    matched = False
                    break
                cand_indents.append(_leading_ws(cand_no_nl))
        if not matched:
            continue
        cand_base = min(cand_indents, key=len)
        if any(not ws.startswith(cand_base) for ws in cand_indents):
            continue
        if [ws[len(cand_base):] for ws in cand_indents] != needle_rel:
            continue
        span_start = offsets[idx]
        last_raw = lines[last_idx]
        span_end = offsets[last_idx] + (len(last_raw) if has_trailing_nl else len(last_raw.rstrip("\r\n")))
        found.append((span_start, span_end, idx + 1, needle_base, cand_base))
        if limit is not None and len(found) >= limit:
            break
    return found


def _reindent_replacement(new_text, needle_base, cand_base):
    normalized = new_text.replace("\r\n", "\n")
    if not normalized or needle_base == cand_base:
        return normalized
    parts = normalized.split("\n")
    non_empty = [p for p in parts if p.strip(" \t")]
    if not non_empty:
        return normalized
    if all(p.startswith(needle_base) for p in non_empty):
        return "\n".join(
            (cand_base + p[len(needle_base):]) if p.strip(" \t") else p
            for p in parts
        )
    if cand_base.startswith(needle_base):
        extra = cand_base[len(needle_base):]
        return "\n".join((extra + p) if p.strip(" \t") else p for p in parts)
    if needle_base.startswith(cand_base):
        drop = needle_base[len(cand_base):]
        if all(p.startswith(drop) for p in non_empty):
            return "\n".join(p[len(drop):] if p.strip(" \t") else p for p in parts)
    return None


def _search_closest_window(lines, norm_needle, win, lo, hi):
    best_score = 0.0
    best_offset = 0
    if not norm_needle or lo >= hi:
        return best_score, best_offset
    norm_lines = [line.strip() for line in lines[lo:hi]]
    window_count = max(1, len(norm_lines) - win + 1)
    for offset in range(window_count):
        candidate = "\n".join(norm_lines[offset:offset + win])
        matcher = difflib.SequenceMatcher(None, norm_needle, candidate)
        if matcher.quick_ratio() <= best_score:
            continue
        score = matcher.ratio()
        if score > best_score:
            best_score = score
            best_offset = offset
    return best_score, lo + best_offset


def _closest_lines_hint(original, offsets, needle, exact_pattern, fallback_pattern, start_line=None):
    if "\n" not in needle and "\\n" in needle:
        unescaped = needle.replace("\\r\\n", "\n").replace("\\n", "\n")
        unescaped_pat = re.compile(r"\r?\n".join(re.escape(s) for s in unescaped.split("\n")))
        hits = _match_line_numbers(unescaped_pat, original, offsets)
        if not hits:
            fb = _trailing_ws_pattern(unescaped)
            if fb is not None:
                hits = _match_line_numbers(fb, original, offsets)
        if not hits:
            hits = [item[2] for item in _find_indented_block_matches(original, offsets, unescaped, limit=5)]
        if hits:
            locs = ", ".join(str(n) for n in hits)
            return f' old_text contains literal "\\n" escapes instead of real newlines (unescaped match at line(s) {locs}).'
    if start_line is not None:
        other = _match_line_numbers(exact_pattern, original, offsets)
        if not other and fallback_pattern is not None:
            other = _match_line_numbers(fallback_pattern, original, offsets)
        if not other:
            indented = _find_indented_block_matches(original, offsets, needle, limit=5)
            other = [item[2] for item in indented]
        if other:
            locs = ", ".join(str(n) for n in other)
            return f" Found match at line(s) {locs} instead of start_line {start_line}."
    lines = re.findall(r"[^\n]*\n|[^\n]+$", original)
    if not lines:
        return ""
    needle_lines = needle.splitlines() or [needle]
    win = max(1, min(len(needle_lines), 12))
    norm_needle = "\n".join(line.strip() for line in needle_lines[:win])
    full_hi = min(len(lines), 2000)
    if start_line is not None:
        lo = max(0, start_line - 1 - 40)
        hi = min(len(lines), start_line - 1 + 40 + win)
        best_score, best_start = _search_closest_window(lines, norm_needle, win, lo, hi)
        if best_score < 0.45 and (lo > 0 or hi < full_hi):
            best_score, best_start = _search_closest_window(lines, norm_needle, win, 0, full_hi)
    else:
        best_score, best_start = _search_closest_window(lines, norm_needle, win, 0, full_hi)
    if best_score >= 0.45:
        return _format_line_snippet(lines, best_start, best_start + win)
    if start_line is not None and 1 <= start_line <= len(lines):
        return _format_line_snippet(lines, start_line - 1, start_line - 1 + win)
    return ""


def make_edit(original, edits, *, include_hints=True, notes=None):
    offsets = [0] + [m.end() for m in re.finditer("\n", original)]
    spans = []
    for i, edit in enumerate(edits, 1):
        needle = edit.old_text.replace("\r\n", "\n")
        pattern = re.compile(r"\r?\n".join(re.escape(s) for s in needle.split("\n")))
        fallback = None
        beg, end = 0, len(original)
        if edit.start_line is not None:
            if edit.start_line > len(offsets):
                raise ValueError(f"Edit {i}: start_line outside document.")
            beg = offsets[edit.start_line - 1]
            end = offsets[edit.start_line] if edit.start_line < len(offsets) else len(original)
        active_pattern = pattern
        match = pattern.search(original, beg)
        if not match or (edit.start_line is not None and match.start() >= end):
            fallback = _trailing_ws_pattern(needle)
            if fallback is not None:
                fb_match = fallback.search(original, beg)
                if fb_match and (edit.start_line is None or fb_match.start() < end):
                    active_pattern = fallback
                    match = fb_match
        span_start = span_end = None
        start_line_fallback = False
        indented_mismatch_line = None
        replacement_text = edit.new_text.replace("\r\n", "\n")
        if match and (edit.start_line is None or match.start() < end):
            second = active_pattern.search(original, match.start() + 1)
            if second and (edit.start_line is None or second.start() < end):
                if include_hints:
                    line_nums = _match_line_numbers(
                        active_pattern, original, offsets, beg, end if edit.start_line is not None else None
                    )
                    if len(line_nums) == 1:
                        locs = f" (multiple matches on line {line_nums[0]})"
                    elif line_nums:
                        locs = f" (matches lines {', '.join(str(n) for n in line_nums)})"
                    else:
                        locs = ""
                else:
                    locs = ""
                raise ValueError(f"Edit {i}: old_text is ambiguous{locs}; include context or a start_line.")
            span_start, span_end = match.start(), match.end()
        else:
            indented = _find_indented_block_matches(
                original, offsets, needle, edit.start_line, limit=5
            )
            if len(indented) > 1:
                if include_hints:
                    locs = f" (matches lines {', '.join(str(item[2]) for item in indented)})"
                else:
                    locs = ""
                raise ValueError(f"Edit {i}: old_text is ambiguous{locs}; include context or a start_line.")
            if len(indented) == 1:
                cand_start, cand_end, cand_line, needle_base, cand_base = indented[0]
                reindented = _reindent_replacement(edit.new_text, needle_base, cand_base)
                if reindented is not None:
                    span_start, span_end = cand_start, cand_end
                    replacement_text = reindented
                else:
                    indented_mismatch_line = cand_line
        if span_start is None and indented_mismatch_line is None and edit.start_line is not None:
            # If start_line is slightly off but old_text is unique across the file,
            # accept the unique match instead of failing (ambiguous matches still fail).
            whole_match = pattern.search(original)
            if whole_match:
                if not pattern.search(original, whole_match.start() + 1):
                    span_start, span_end = whole_match.start(), whole_match.end()
                    start_line_fallback = True
            else:
                fb_pat = fallback if fallback is not None else _trailing_ws_pattern(needle)
                fb_whole = fb_pat.search(original) if fb_pat is not None else None
                if fb_whole:
                    if not fb_pat.search(original, fb_whole.start() + 1):
                        span_start, span_end = fb_whole.start(), fb_whole.end()
                        start_line_fallback = True
                else:
                    indented_any = _find_indented_block_matches(original, offsets, needle, None, limit=2)
                    if len(indented_any) == 1:
                        cand_start, cand_end, cand_line, needle_base, cand_base = indented_any[0]
                        reindented = _reindent_replacement(edit.new_text, needle_base, cand_base)
                        if reindented is not None:
                            span_start, span_end = cand_start, cand_end
                            replacement_text = reindented
                            start_line_fallback = True
                        else:
                            indented_mismatch_line = cand_line
        if span_start is None:
            if indented_mismatch_line is not None:
                hint = (
                    f" Matched block at line {indented_mismatch_line} with different indentation, "
                    "but new_text uses incompatible indentation (e.g. mixed tabs/spaces)."
                    if include_hints else ""
                )
            else:
                hint = (
                    _closest_lines_hint(original, offsets, needle, pattern, fallback, edit.start_line)
                    if include_hints else ""
                )
            raise ValueError(f"Edit {i}: old_text does not match; read_lines again.{hint}")
        # Preserve the local newline convention even when the client supplied LF.
        line_idx = bisect.bisect_right(offsets, span_start) - 1
        if start_line_fallback and include_hints and notes is not None:
            notes.append(
                f"Edit {i}: start_line {edit.start_line} missed; applied unique match at line {line_idx + 1}."
            )
        nearby = original[offsets[line_idx]:offsets[line_idx+1]] if line_idx+1 < len(offsets) else original
        matched_text = original[span_start:span_end]
        sample = matched_text if "\n" in matched_text else nearby
        first_nl = sample.find("\n")
        sep = "\r\n" if first_nl > 0 and sample[first_nl-1] == "\r" else "\n"
        spans.append((span_start, span_end, replacement_text.replace("\n", sep)))
    parts, last = [], 0
    for a, b, value in sorted(spans):
        if a < last:
            raise ValueError("Overlapping edits; nothing was written.")
        parts.extend([original[last:a], value])
        last = b
    return "".join([*parts, original[last:]])


def unified(before, after, name):
    pieces = []
    for line in difflib.unified_diff(before.splitlines(keepends=True), after.splitlines(keepends=True),
                                     fromfile=f"a/{name}", tofile=f"b/{name}"):
        pieces.append(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n")
    return "".join(pieces)


def patch_at(path, name, expected, edits, dry_run, return_diff=False):
    with _writers, pin_parents(path):
        sha, before = read_text(path)
        if sha != expected:
            raise ValueError(f"Stale sha256. Current sha256={sha}; re-read before editing.")
        notes = []
        after = make_edit(before, edits, notes=notes)
        data = after.encode("utf-8")
        if len(data) > MAX_FILE:
            raise ValueError("Result would exceed the 8 MiB project text limit.")
        if b"\x00" in data:
            raise ValueError("A text patch cannot contain NUL bytes.")
        changed = before != after
        include_diff = bool(dry_run or return_diff)
        diff = unified(before, after, name) if include_diff else ""
        if changed and not dry_run:
            _, mode = prepare_write_target(path, overwrite=True)
            fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".bridge-edit-")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                    set_file_mode(f.fileno(), mode)
                if read_text(path)[0] != sha:
                    raise ValueError("File changed while staging this edit; nothing was written.")
                commit_temp_file(tmp, path, exists=True, overwrite=True)
            finally:
                Path(tmp).unlink(missing_ok=True)
    result = {"path": str(path), "before_sha256": sha, "after_sha256": hashlib.sha256(data).hexdigest(),
              "changed": changed, "written": changed and not dry_run}
    if include_diff:
        result["diff"] = diff[:RESPONSE_LIMIT]
        result["diff_truncated"] = len(diff) > RESPONSE_LIMIT
    if notes:
        result["notes"] = notes
    return result


@dataclass
class PlannedPatch:
    path: Path
    before: str
    after: str
    before_sha256: str
    after_sha256: str
    mode: int | None
    notes: tuple[str, ...] = ()


def plan_patches(paths, files, dry_run, *, include_hints=True):
    plans, errors = [], []
    for path, item in zip(paths, files):
        try:
            sha, before = read_text(path)
            if sha != item.expected_sha256:
                if include_hints:
                    raise ValueError(f"Stale sha256. Current sha256={sha}; re-read before editing.")
                raise ValueError("Stale sha256; re-read before editing.")
            notes = []
            after = make_edit(before, item.edits, include_hints=include_hints, notes=notes)
            data = after.encode("utf-8")
            if len(data) > MAX_FILE:
                raise ValueError("Result would exceed the 8 MiB project text limit.")
            if b"\x00" in data:
                raise ValueError("A text patch cannot contain NUL bytes.")
            mode = None
            if after != before and not dry_run:
                _, mode = prepare_write_target(path, overwrite=True)
            plans.append(PlannedPatch(path, before, after, sha, hashlib.sha256(data).hexdigest(), mode, tuple(notes)))
        except (OSError, ValueError) as exc:
            errors.append(f"{item.path}: {exc}")
    if errors:
        raise ValueError("Batch patch validation failed; nothing was written:\n" + "\n".join(errors))
    return plans


def _stage_text(stack, path, data, mode):
    stack.enter_context(pin_parents(path))
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".bridge-edit-")
    stack.callback(Path(tmp).unlink, missing_ok=True)
    with os.fdopen(fd, "wb") as stream:
        stream.write(data)
        set_file_mode(stream.fileno(), mode)
    return tmp


def _restore_patch(plan, written_file):
    def unchanged(path):
        if (path.resolve() != path or not os.path.samestat(path.stat(), written_file)
                or read_text(path)[0] != plan.after_sha256):
            raise ValueError("File changed after it was written.")

    # A rollback restores this call's own write, not the version in its approval snapshot.
    token = before_publish.set(unchanged)
    try:
        write_bytes_atomic(plan.path, plan.before.encode("utf-8"), overwrite=True)
    finally:
        before_publish.reset(token)


def _publish_patches(plans):
    with ExitStack() as stack:
        staged = [(plan, _stage_text(stack, plan.path, plan.after.encode("utf-8"), plan.mode))
                  for plan in plans if plan.mode is not None]
        published = []
        try:
            for plan, tmp in staged:
                if read_text(plan.path)[0] != plan.before_sha256:
                    raise ValueError("File changed while staging this edit.")
                written_file = Path(tmp).stat()
                commit_temp_file(tmp, plan.path, exists=True, overwrite=True)
                published.append((plan, written_file))
        except Exception as exc:
            unrestored = []
            for done, written_file in reversed(published):
                try:
                    _restore_patch(done, written_file)
                except Exception as rollback_error:
                    unrestored.append(f"{done.path}: {rollback_error}")
            recovery = "Could not restore:\n" + "\n".join(unrestored) if unrestored else "No batch changes remain."
            raise ValueError(f"{plan.path}: {exc}\n{recovery}") from exc
    return bool(staged)


def _patch_batch(projects, files, dry_run, project, worktree, return_diff=False):
    ssh_match = projects.ssh_spec(project)
    if ssh_match is not None:
        if worktree is not None:
            raise ValueError("Linked worktree override is not supported for SSH workspaces.")
        _, spec = ssh_match
        return projects.ssh.call(
            spec,
            "patch_batch",
            {
                "files": [item.model_dump() for item in files],
                "dry_run": dry_run,
                "return_diff": return_diff,
            },
            timeout=30.0,
        )
    _, _, checkout = projects.select(project, worktree)
    include_diff = bool(dry_run or return_diff)
    with _writers:
        paths = batch_paths(projects, checkout, (item.path for item in files))
        plans = plan_patches(paths, files, dry_run)
        diff = "".join(unified(plan.before, plan.after, plan.path.relative_to(checkout)) for plan in plans) if include_diff else ""
        written = not dry_run and _publish_patches(plans)
    result = {"checkout": str(checkout), "written": written,
              "files": [{"path": str(plan.path), "before_sha256": plan.before_sha256,
                         "after_sha256": plan.after_sha256, "changed": plan.before != plan.after,
                         **({"notes": list(plan.notes)} if plan.notes else {})} for plan in plans]}
    if include_diff:
        result["diff"] = diff[:RESPONSE_LIMIT]
        result["diff_truncated"] = len(diff) > RESPONSE_LIMIT
    return result


def batch_write_data(content):
    data = content.encode("utf-8")
    if len(data) > WRITE_FILE_LIMIT:
        raise ValueError("A file may contain at most 96 KiB of UTF-8 text.")
    if b"\x00" in data:
        raise ValueError("A text file cannot contain NUL bytes.")
    return data


def _write_batch(projects, files, project, worktree):
    ssh_match = projects.ssh_spec(project)
    if ssh_match is not None:
        if worktree is not None:
            raise ValueError("Linked worktree override is not supported for SSH workspaces.")
        _, spec = ssh_match
        return projects.ssh.call(
            spec,
            "write_batch",
            {"files": [item.model_dump() for item in files]},
            timeout=30.0,
        )
    _, _, checkout = projects.select(project, worktree)
    results = []
    with _writers:
        paths = batch_paths(projects, checkout, (item.path for item in files))
        for path, item in zip(paths, files):
            info = {"requested_path": item.path, "path": str(path)}
            try:
                data = batch_write_data(item.content)
                with ExitStack() as stack:
                    exists, mode = prepare_write_target(path, item.overwrite)
                    sha = read_text(path)[0] if exists else None
                    tmp = _stage_text(stack, path, data, mode)
                    if exists and read_text(path)[0] != sha:
                        raise ValueError("File changed while staging this write.")
                    commit_temp_file(tmp, path, exists=exists, overwrite=exists)
                results.append({**info, "ok": True, "bytes": len(data), "created": not exists, "overwritten": exists})
            except (OSError, ValueError) as exc:
                results.append({**info, "ok": False, "error": str(exc)})
    return {"checkout": str(checkout), "results": results}


def _read_batch(projects, files, project, worktree):
    ssh_match = projects.ssh_spec(project)
    if ssh_match is not None:
        if worktree is not None:
            raise ValueError("Linked worktree override is not supported for SSH workspaces.")
        _, spec = ssh_match
        return projects.ssh.call(
            spec,
            "read_batch",
            {"files": [item.model_dump() for item in files]},
            timeout=25.0,
            retry_on_disconnect=True,
        )
    _, _, checkout = projects.select(project, worktree)
    results = []
    for item in files:
        try:
            page = lines_at(projects.path(checkout, item.path), item.start_line, item.max_lines)
            results.append({"requested_path": item.path, "ok": True, **page})
        except (OSError, ValueError, UnicodeError) as exc:
            results.append({"requested_path": item.path, "ok": False, "error": str(exc)})
    return {"checkout": str(checkout), "results": results}


def add_edit_tools(mcp, projects):
    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    def read_lines(path: str, start_line: Annotated[int, Field(ge=1)] = 1,
                   max_lines: Annotated[int, Field(ge=1, le=400)] = 100,
                   project: str | None = None, worktree: str | None = None) -> dict:
        """Read numbered lines (1-based) of a local UTF-8 source/project file (按行号读取本机项目代码/文本文件). Returns exact text, next_line and whole-file sha256 for apply_patch."""
        ssh_match = projects.ssh_spec(project)
        if ssh_match is not None:
            if worktree is not None:
                raise ValueError("Linked worktree override is not supported for SSH workspaces.")
            _, spec = ssh_match
            return projects.ssh.call(
                spec, "read_lines", {"path": path, "start_line": start_line, "max_lines": max_lines},
                timeout=20.0, retry_on_disconnect=True,
            )
        _, _, checkout = projects.select(project, worktree)
        return lines_at(projects.path(checkout, path), start_line, max_lines)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def read_project_files(
        files: Annotated[list[FilePage], Field(min_length=1, max_length=12)],
        project: str | None = None, worktree: str | None = None,
    ) -> dict:
        """Batch-read up to 12 local project UTF-8 file ranges in one call (批量读取本机项目多个代码/文本文件). Each result includes its full-file sha256 for apply_patch, numbered range and next_line. Paths stay in the selected checkout; a failed file is reported separately without losing other results."""
        return await asyncio.to_thread(_read_batch, projects, files, project, worktree)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    def apply_patch(path: str, expected_sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")],
                    edits: Annotated[list[Edit], Field(min_length=1, max_length=24)],
                    dry_run: bool = False, return_diff: bool = False,
                    project: str | None = None, worktree: str | None = None) -> dict:
        """Edit an existing local project file by replacing exact old_text with new_text (精准修改本机代码/项目文件，优先使用，会弹出本机 Diff 审批); all edits refer to the original. Rejects stale hashes, ambiguous or overlapping matches. Optional start_line disambiguates; dry_run previews the unified diff; set return_diff=true to include the unified diff after writing."""
        ssh_match = projects.ssh_spec(project)
        if ssh_match is not None:
            if worktree is not None:
                raise ValueError("Linked worktree override is not supported for SSH workspaces.")
            _, spec = ssh_match
            return projects.ssh.call(
                spec,
                "apply_patch",
                {
                    "path": path,
                    "expected_sha256": expected_sha256,
                    "edits": [e.model_dump() for e in edits],
                    "dry_run": dry_run,
                    "return_diff": return_diff,
                },
                timeout=30.0,
            )
        _, _, checkout = projects.select(project, worktree)
        dest = projects.path(checkout, path)
        return patch_at(dest, str(dest.relative_to(checkout)), expected_sha256, edits, dry_run, return_diff=return_diff)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    async def patch_project_files(
        files: Annotated[list[PatchFile], Field(min_length=1, max_length=8), AfterValidator(_limit_batch_edits)],
        dry_run: bool = False, return_diff: bool = False,
        project: str | None = None, worktree: str | None = None,
    ) -> dict[str, Any]:
        """Patch 1–8 local UTF-8 files (8 MiB/file, 1–12 edits/file, 36 edits total).
        Use expected_sha256 and exact old_text. dry_run previews only; set return_diff=true to include unified diff after writing.
        Report all invalid files without writing; attempt rollback on publish failure.
        批量补丁：1–8 个本机 UTF-8 文件，每个最多 8 MiB、1–12 处修改，合计最多 36 处。
        校验失败汇总报错、不写盘；替换中途失败尽力回滚。"""
        return await asyncio.to_thread(_patch_batch, projects, files, dry_run, project, worktree, return_diff=return_diff)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    async def write_project_files(
        files: Annotated[list[WriteFile], Field(min_length=1, max_length=6), AfterValidator(_limit_batch_bytes)],
        project: str | None = None, worktree: str | None = None,
    ) -> dict[str, Any]:
        """Write 1–6 local UTF-8 files (96 KiB/file, 256 KiB total).
        Batch validation failure writes nothing. Existing files require overwrite=true.
        Returns per-file results; a file failure does not roll back successful writes.
        批量写入 1–6 个本机 UTF-8 文件，单个最多 96 KiB，合计最多 256 KiB。
        整批校验失败不写盘；单项失败不影响其余文件，不回滚成功项。"""
        return await asyncio.to_thread(_write_batch, projects, files, project, worktree)
