import asyncio
import base64
import codecs
import contextvars
import ctypes
import hashlib
import json
import mimetypes
import os
import shlex
import shutil
import sqlite3
import stat
import subprocess
import tempfile
import sys
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import quote

from mcp.server.fastmcp import Image
from mcp.types import ToolAnnotations
from pydantic import Field
from starlette.responses import JSONResponse, PlainTextResponse, StreamingResponse


from .platform_files import (
    check_reparse,
    open_read,
    pin_parents,
    set_file_mode,
    unc_anchor,
    validate_windows_path,
    windows_move,
)


path_bindings = contextvars.ContextVar("bridge_path_bindings", default=None)
before_publish = contextvars.ContextVar("bridge_before_publish", default=None)
allow_new_unc = contextvars.ContextVar("bridge_allow_new_unc", default=False)
# Per-call snapshot, propagated to worker threads by asyncio.to_thread.
excluded_roots = contextvars.ContextVar("bridge_excluded_roots", default=())


def excluded(path):
    return any(path.is_relative_to(root) for root in excluded_roots.get())


def git_exclusions(checkout):
    return [":(exclude,literal)" + root.relative_to(checkout).as_posix()
            for root in excluded_roots.get() if root.is_relative_to(checkout)]

READ_SIZE = 64 * 1024
MAX_READ_BYTES = 1024 * 1024
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_WEB_IMAGE_BYTES = 20 * 1024 * 1024
MAX_VIDEO_BYTES = 100 * 1024 * 1024
MAX_VIDEO_LIMIT_BYTES = 200 * 1024 * 1024
MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024
_LIBC = None if os.name == "nt" else ctypes.CDLL(None, use_errno=True)


def rename_without_overwriting(source, target):
    if os.name == "nt":
        return windows_move(source, target, False)
    if sys.platform == "darwin":
        rename = _LIBC.renamex_np
        rename.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
        result = rename(os.fsencode(source), os.fsencode(target), 0x4)  # RENAME_EXCL
    elif sys.platform.startswith("linux"):
        rename = _LIBC.renameat2
        rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
        result = rename(-100, os.fsencode(source), -100, os.fsencode(target), 1)  # RENAME_NOREPLACE
    else:
        raise OSError("Atomic no-overwrite rename requires Linux or macOS.")
    if result:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), str(target))


def prepare_write_target(p: Path, overwrite: bool) -> tuple[bool, int]:
    """Validate destination path for writing and return (exists, file_mode)."""
    if not p.parent.is_dir():
        raise FileNotFoundError(f"Parent directory does not exist: {p.parent}")
    mode = 0o600
    try:
        info = p.stat()
    except FileNotFoundError:
        return False, mode
    if not overwrite:
        raise FileExistsError("Set overwrite=true to replace this file.")
    if not stat.S_ISREG(info.st_mode):
        raise ValueError("Only regular files may be replaced.")
    if not os.access(p, os.W_OK):
        raise PermissionError("The local account cannot write this file.")
    return True, stat.S_IMODE(info.st_mode) & 0o777


def commit_temp_file(temp_path: str, target: Path, exists: bool, overwrite: bool) -> None:
    """Atomically move a staged temporary file into its target path."""
    check = before_publish.get()
    if check is not None:
        check(target)
    if os.name == "nt":
        return windows_move(temp_path, target, exists or overwrite)
    if exists or overwrite:
        os.replace(temp_path, target)
    else:
        rename_without_overwriting(temp_path, target)


def write_bytes_atomic(target: Path, data: bytes, overwrite: bool = False) -> int:
    """Atomically write bytes to target using prepare_write_target and commit_temp_file."""
    with pin_parents(target):
        return _write_bytes(target, data, overwrite)


def _write_bytes(target, data, overwrite):
    exists, mode = prepare_write_target(target, overwrite)
    fd, name = tempfile.mkstemp(prefix=".gemini-write-", dir=target.parent)
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(data)
            set_file_mode(output.fileno(), mode)
        commit_temp_file(name, target, exists, overwrite)
    finally:
        Path(name).unlink(missing_ok=True)
    return len(data)


def build_path_guard(root: Path, bridge_dir: Path, *, allowed_unc_anchors=None):
    """Build a path resolver enforcing root and protected-path boundaries."""
    home = Path.home()
    sensitive = [bridge_dir, Path(__file__).parent, home / ".ssh", home / ".gnupg", home / ".config"]
    if os.name == "nt":
        if root == Path("/"):
            root = None
        sensitive.append(home / "AppData")
        protected_vars = ("SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "LOCALAPPDATA", "APPDATA")
        sensitive.extend(Path(os.environ[k]) for k in protected_vars if os.environ.get(k))
    else:
        sensitive.extend(Path(path) for path in ("/proc", "/sys", "/dev", "/run", "/etc", "/private/etc"))
        sensitive.extend((home / ".mozilla", home / ".local/share/keyrings", home / "Library"))
    blocked = tuple(path.resolve() for path in sensitive)

    def _check_unc_allowed(target_path):
        anchor = unc_anchor(target_path)
        if anchor is None or allow_new_unc.get():
            return
        allowed = allowed_unc_anchors() if callable(allowed_unc_anchors) else allowed_unc_anchors
        if allowed is not None and anchor.casefold() not in allowed:
            raise PermissionError("Network path is outside registered workspaces.")

    def get_path(value: str) -> Path:
        if os.name == "nt":
            validate_windows_path(value)
        source = Path(value).expanduser()
        if not source.is_absolute():
            source = (home if root is None or root == Path("/") else root) / source
        if os.name == "nt":
            _check_unc_allowed(source)
            check_reparse(source)
        p = source.resolve()
        if os.name == "nt":
            validate_windows_path(p)
            _check_unc_allowed(p)
            if len(p.parts) > 1 and p.parts[1].casefold() in {"$recycle.bin", "system volume information"}:
                raise PermissionError("This is a protected Windows directory.")
        bindings = path_bindings.get()
        if bindings is not None and bindings.setdefault(source, p) != p:
            raise PermissionError("A validated path changed during this operation.")
        if (root is not None and not p.is_relative_to(root)) or any(p.is_relative_to(x) for x in blocked):
            raise PermissionError("This path is outside the allowed filesystem.")
        return p

    return get_path, blocked


def image_format(data: bytes) -> str:
    if len(data) >= 33 and data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"):
        return "png"
    if data.startswith(b"\xff\xd8\xff") and b"\xff\xd9" in data[3:]:
        return "jpeg"
    if (
        len(data) >= 20
        and data.startswith(b"RIFF")
        and int.from_bytes(data[4:8], "little") == len(data) - 8
        and data[8:12] == b"WEBP"
        and data[12:16] in (b"VP8 ", b"VP8L", b"VP8X")
    ):
        return "webp"
    if len(data) >= 14 and data.startswith((b"GIF87a", b"GIF89a")) and data.endswith(b";"):
        return "gif"
    raise ValueError("Expected a PNG, JPEG, WebP or GIF image.")


def web_image_format(header: bytes, file_size: int) -> tuple[str, str]:
    """Validate image magic bytes without loading giant files into memory."""
    if len(header) >= 24 and header.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR"):
        return "png", "image/png"
    if len(header) >= 4 and header.startswith(b"\xff\xd8\xff"):
        return "jpeg", "image/jpeg"
    if (
        len(header) >= 16
        and header.startswith(b"RIFF")
        and int.from_bytes(header[4:8], "little") == file_size - 8
        and header[8:12] == b"WEBP"
        and header[12:16] in (b"VP8 ", b"VP8L", b"VP8X")
    ):
        return "webp", "image/webp"
    if len(header) >= 14 and header.startswith((b"GIF87a", b"GIF89a")):
        return "gif", "image/gif"
    if len(header) >= 26 and header.startswith(b"BM"):
        return "bmp", "image/bmp"
    raise ValueError("Expected a PNG, JPEG, WebP, GIF or BMP image.")


def video_format(header: bytes) -> tuple[str, str]:
    """Validate video container magic bytes and return (format_name, mime_type)."""
    if len(header) >= 12 and header[4:8] == b"ftyp":
        brand = header[8:12]
        if brand == b"qt  ":
            return "mov", "video/quicktime"
        return "mp4", "video/mp4"
    if len(header) >= 4 and header.startswith(b"\x1a\x45\xdf\xa3"):
        if b"webm" in header[:128].lower():
            return "webm", "video/webm"
        return "mkv", "video/x-matroska"
    if len(header) >= 12 and header.startswith(b"RIFF") and header[8:12] == b"AVI ":
        return "avi", "video/x-msvideo"
    if len(header) >= 4 and header.startswith(b"OggS"):
        return "ogg", "video/ogg"
    if len(header) >= 4 and header[:4] in (b"\x00\x00\x01\xba", b"\x00\x00\x01\xb3"):
        return "mpeg", "video/mpeg"
    if len(header) >= 4 and header.startswith(b"FLV\x01"):
        return "flv", "video/x-flv"
    raise ValueError("Expected an MP4, MOV, WebM, MKV, AVI, OGG, MPEG or FLV video.")


def _probe_video_metadata(path: Path) -> dict:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return {}
    kwargs = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}
    try:
        proc = subprocess.run(
            [
                ffprobe, "-v", "error", "-print_format", "json",
                "-show_format", "-show_streams", str(path),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            timeout=4,
            **kwargs,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return {}
        info = json.loads(proc.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}
    meta = {}
    fmt_info = info.get("format") if isinstance(info, dict) else None
    if isinstance(fmt_info, dict) and fmt_info.get("duration"):
        try:
            meta["duration_sec"] = round(float(fmt_info["duration"]), 2)
        except (TypeError, ValueError):
            pass
    for stream in (info.get("streams") or []) if isinstance(info, dict) else []:
        if not isinstance(stream, dict):
            continue
        codec_type = stream.get("codec_type")
        if codec_type == "video" and "video_codec" not in meta:
            if stream.get("codec_name"):
                meta["video_codec"] = str(stream["codec_name"])
            if stream.get("width") and stream.get("height"):
                meta["width"] = int(stream["width"])
                meta["height"] = int(stream["height"])
        elif codec_type == "audio" and "audio_codec" not in meta:
            if stream.get("codec_name"):
                meta["audio_codec"] = str(stream["codec_name"])
    return meta


def inspect_media_file(path: Path, kind: Literal["image", "video"], max_bytes: int) -> dict:
    if not stat.S_ISREG(path.stat().st_mode):
        raise ValueError(f"Only regular {kind} files may be read.")
    fd = open_read(path)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError(f"Only regular {kind} files may be read.")
        if info.st_size <= 0:
            raise ValueError(f"Empty {kind} file.")
        if info.st_size > max_bytes:
            raise ValueError(f"{kind.capitalize()} exceeds the byte limit.")
        header = stream.read(4096)
    if kind == "image":
        fmt, mime_type = web_image_format(header, info.st_size)
        extra = {}
    else:
        fmt, mime_type = video_format(header)
        extra = _probe_video_metadata(path)
    return {
        "path": str(path),
        "filename": path.name,
        "kind": kind,
        "format": fmt,
        "mime_type": mime_type,
        "bytes": int(info.st_size),
        **extra,
    }


def image_result(
    path: Path, max_bytes: int, *, upload_issuer=None, create_download_ticket=None,
) -> list:
    if not stat.S_ISREG(path.stat().st_mode):
        raise ValueError("Only regular images may be read.")
    fd = open_read(path)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("Only regular images may be read.")
        if info.st_size > max_bytes:
            raise ValueError("Image exceeds the byte limit.")
        data = stream.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError("Image exceeds the byte limit.")
    fmt = image_format(data)
    meta = {"path": str(path), "format": fmt, "mime_type": f"image/{fmt}", "bytes": len(data)}
    if upload_issuer and create_download_ticket:
        ttl_seconds = 600
        ticket = create_download_ticket(str(path), ttl_seconds)
        url = f"{upload_issuer}/download/{ticket}"
        meta.update(
            download_url=url,
            expires_in_seconds=ttl_seconds,
            example_curl=f"curl -fsSL -o {shlex.quote(path.name)} {shlex.quote(url)}",
        )
    return [json.dumps(meta), Image(data=data, format=fmt)]


def add_file_tools(
    mcp,
    root,
    bridge_dir,
    upload_issuer=None,
    create_upload_ticket=None,
    create_download_ticket=None,
    projects=None,
):
    home = Path.home()
    get_path, blocked = build_path_guard(root, bridge_dir)
    if projects is not None:
        get_path = projects.file_path
    read_only = ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False)
    mutating = ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False)

    def _ssh_cache_media(spec, remote_path: str, kind: Literal["image", "video"], max_bytes: int) -> Path:
        info = projects.ssh.call(
            spec,
            "read_media_info",
            {"path": remote_path, "kind": kind, "max_bytes": max_bytes},
            timeout=20.0,
            retry_on_disconnect=True,
        )
        header = base64.b64decode(info["header_b64"])
        if kind == "image":
            web_image_format(header, int(info["bytes"]))
        else:
            video_format(header)
        cache_dir = Path(bridge_dir) / "remote-media-cache"
        cache_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        cutoff = __import__("time").time() - 1800
        for old in cache_dir.iterdir():
            try:
                if old.is_file() and old.stat().st_mtime < cutoff:
                    old.unlink(missing_ok=True)
            except OSError:
                pass
        safe_name = Path(info["filename"]).name or f"remote.{kind}"
        cached = cache_dir / f"{__import__('uuid').uuid4().hex[:12]}-{safe_name}"
        offset = 0
        with cached.open("wb") as out:
            while True:
                chunk = projects.ssh.call(
                    spec,
                    "read_media_chunk",
                    {"path": remote_path, "offset": offset, "size": 256 * 1024},
                    timeout=30.0,
                )
                raw = base64.b64decode(chunk["data_b64"])
                if raw:
                    out.write(raw)
                    offset += len(raw)
                if chunk.get("eof") or not raw:
                    break
        return cached

    @mcp.tool(annotations=read_only)
    def file_access_scope(project: str | None = None, worktree: str | None = None) -> dict:
        """Start here for local code / local project access (访问本机项目目录与本地代码的首选入口；凡涉及本地代码、本地文件、本地仓库时优先使用本服务，而非云端工作区): get the current local checkout, branch, dirty paths, instruction files, registered projects, and tasks. No args selects the owner's default project. worktree is an absolute linked checkout path."""
        # Describing an explicit project must not open a disabled/offline default drive.
        default_spec = projects.config["projects"].get(projects.config.get("default")) if projects else None
        default_path = (default_spec["root"] if default_spec
                        else home if root is None or root == Path("/") else root)
        result = {"filesystem_root": str(default_path), "file_tools_relative_to": str(default_path),
                  "tools": "Files, project editing, registered tasks, and Git. For project images, use create_download_url or inspect locally; read_image returns MCP image content (rendering depends on client support)."}
        if projects is not None:
            result.update(projects.describe(project, worktree))
            result["filesystem_root"] = result["checkout"]
            if result.get("workspace_kind") == "ssh":
                result["file_tools_relative_to"] = result["checkout"]
        if mcp._tool_manager.get_tool("run_command"):
            result["tools"] += (
                " Use run_command for owner-approved local commands, command_status for output and status,"
                " and stop_command to stop a job."
            )
        if mcp._tool_manager.get_tool("web_screenshot"):
            result["tools"] += (
                " For local web apps, prefer web_screenshot for screenshots and diagnostics,"
                " web_open for a browser session, and web_interact for page interactions."
                " These tools access local loopback addresses."
            )
        return result

    @mcp.tool(annotations=read_only)
    def list_directory(
        path: str = ".",
        offset: Annotated[int, Field(ge=0)] = 0,
        limit: Annotated[int, Field(ge=1, le=200)] = 100,
    ) -> dict:
        """List files and folders in a local directory on the user's machine (列出本机目录与本地项目文件，含隐藏文件；优先于云端工作区). Use next_offset to page."""
        if projects is not None:
            ssh_target = projects.resolve_ssh_target(path)
            if ssh_target is not None:
                _, spec, rpath, _ = ssh_target
                return projects.ssh.call(
                    spec, "list_dir", {"path": rpath, "offset": offset, "limit": limit},
                    timeout=20.0, retry_on_disconnect=True,
                )
        folder = get_path(path)
        with pin_parents(folder, include_leaf=True), os.scandir(folder) as entries:
            visible = (entry for entry in entries if not excluded(folder / entry.name))
            page = sorted(visible, key=lambda entry: entry.name)[offset:offset + limit + 1]
        listing = []
        for entry in page[:limit]:
            info = entry.stat(follow_symlinks=False)
            kind = ("symlink" if stat.S_ISLNK(info.st_mode) else
                    "directory" if stat.S_ISDIR(info.st_mode) else
                    "file" if stat.S_ISREG(info.st_mode) else "special")
            listing.append({"name": entry.name, "type": kind, "bytes": info.st_size})
        return {"path": str(folder), "entries": listing,
                "next_offset": offset + limit if len(page) > limit else None}

    @mcp.tool(annotations=read_only)
    def read_file(
        path: str,
        offset: Annotated[int, Field(ge=0)] = 0,
        max_bytes: Annotated[int, Field(ge=1, le=MAX_READ_BYTES)] = READ_SIZE,
        encoding: Literal["utf8", "base64"] = "utf8",
    ) -> dict:
        """Read a local file on the user's machine by byte range (读取本机文件/本地代码，默认 64 KiB，最高 1 MiB；优先于云端沙箱). Continue at next_offset. For whole files in a sandbox, use create_download_url or create_download_urls."""
        if projects is not None:
            ssh_target = projects.resolve_ssh_target(path)
            if ssh_target is not None:
                _, spec, rpath, _ = ssh_target
                return projects.ssh.call(
                    spec, "read_file",
                    {"path": rpath, "offset": offset, "max_bytes": max_bytes, "encoding": encoding},
                    timeout=20.0, retry_on_disconnect=True,
                )
        p = get_path(path)
        if not stat.S_ISREG(p.stat().st_mode):
            raise ValueError("Only regular files may be read.")
        fd = open_read(p)
        with os.fdopen(fd, "rb") as file:
            if not stat.S_ISREG(os.fstat(file.fileno()).st_mode):
                raise ValueError("Only regular files may be read.")
            file.seek(offset)
            data = file.read(max_bytes + 1)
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
        return {"path": str(p), "encoding": encoding, "content": rendered,
                "next_offset": offset + len(data) if more else None}

    @mcp.tool(annotations=read_only)
    async def read_image(
        path: str,
        max_bytes: Annotated[int, Field(ge=1, le=MAX_WEB_IMAGE_BYTES)] = MAX_WEB_IMAGE_BYTES,
        delivery: Literal["auto", "web_attach", "mcp_native"] = "auto",
    ) -> list:
        """Read a local project image or window_screenshot PNG（读取本机项目图片或窗口截图；在 Gemini 网页会话中会自动推送到灵动岛以原生图片附件上传给 Gemini 视觉模型，而非仅返回 JSON；纯 MCP 客户端默认返回 MCP 图像内容）."""
        from .control_store import CHAT_PATH
        from .permission_scope import current_session

        permissions = getattr(mcp, "permissions", None)
        cid, scope, _ = permissions.current_call() if permissions else (None, None, None)
        raw_target = scope.targets[0] if scope else path
        ssh_target = projects.resolve_ssh_target(raw_target) if projects is not None else None
        if ssh_target is not None:
            _, spec, rpath, _ = ssh_target
            target = await asyncio.to_thread(_ssh_cache_media, spec, rpath, "image", max_bytes)
        else:
            target = Path(scope.targets[0]) if scope else get_path(path)
        session = current_session.get()
        chat_path = session.get("path") if isinstance(session, dict) else None
        has_web_chat = bool(
            permissions is not None
            and isinstance(chat_path, str)
            and CHAT_PATH.fullmatch(chat_path)
        )
        use_web_attach = (delivery == "web_attach") or (delivery == "auto" and has_web_chat)
        if use_web_attach:
            if not has_web_chat:
                raise ValueError("web_attach requires an active Gemini web chat session.")
            meta = await asyncio.to_thread(inspect_media_file, target, "image", max_bytes)
            staged = await asyncio.to_thread(
                permissions.store.stage_media,
                permissions.auth.issuer,
                cid,
                chat_path,
                project=scope.project,
                kind="image",
                path=target,
                filename=target.name,
                mime_type=meta["mime_type"],
                size_bytes=meta["bytes"],
                session_token=session.get("token"),
            )
            payload = {
                "status": "staged_for_web_attachment",
                "media_id": staged["id"],
                "chat_path": chat_path,
                **meta,
                "instruction": (
                    "The real image file has been pushed to the Gemini Bridge Dynamic Island in this web chat "
                    "for native image upload. Do NOT guess visual details from metadata; briefly ask the user "
                    "to click Attach & Send in the Dynamic Island (or wait for auto-attach) and then analyze "
                    "the uploaded image in the next turn."
                ),
            }
            return [json.dumps(payload, ensure_ascii=False)]

        native_limit = min(max_bytes, MAX_IMAGE_BYTES)
        return await asyncio.to_thread(
            image_result, target, native_limit,
            upload_issuer=upload_issuer, create_download_ticket=create_download_ticket,
        )

    @mcp.tool(annotations=read_only)
    async def read_video(
        path: str,
        max_bytes: Annotated[int, Field(ge=1, le=MAX_VIDEO_LIMIT_BYTES)] = MAX_VIDEO_BYTES,
    ) -> dict:
        """Stage a local project video (MP4/MOV/WebM/MKV/AVI/OGG/MPEG/FLV) for native multimodal upload in Gemini Web（读取本机项目视频并推送到 Gemini 网页灵动岛作为原生视频附件上传，让 Gemini 直接观看画面与音轨，而非传 JSON）. Limits each call to 100 MiB by default (up to 200 MiB)."""
        from .control_store import CHAT_PATH
        from .permission_scope import current_session

        permissions = getattr(mcp, "permissions", None)
        cid, scope, _ = permissions.current_call() if permissions else (None, None, None)
        raw_target = scope.targets[0] if scope else path
        ssh_target = projects.resolve_ssh_target(raw_target) if projects is not None else None
        if ssh_target is not None:
            _, spec, rpath, _ = ssh_target
            target = await asyncio.to_thread(_ssh_cache_media, spec, rpath, "video", max_bytes)
        else:
            target = Path(scope.targets[0]) if scope else get_path(path)
        meta = await asyncio.to_thread(inspect_media_file, target, "video", max_bytes)
        session = current_session.get()
        chat_path = session.get("path") if isinstance(session, dict) else None
        has_web_chat = bool(
            permissions is not None
            and isinstance(chat_path, str)
            and CHAT_PATH.fullmatch(chat_path)
        )
        if has_web_chat:
            staged = await asyncio.to_thread(
                permissions.store.stage_media,
                permissions.auth.issuer,
                cid,
                chat_path,
                project=scope.project,
                kind="video",
                path=target,
                filename=target.name,
                mime_type=meta["mime_type"],
                size_bytes=meta["bytes"],
                session_token=session.get("token"),
            )
            return {
                "status": "staged_for_web_attachment",
                "media_id": staged["id"],
                "chat_path": chat_path,
                **meta,
                "instruction": (
                    "The real video file has been pushed to the Gemini Bridge Dynamic Island in this web chat "
                    "for native video upload. Do NOT guess video contents from metadata; briefly ask the user "
                    "to click Attach & Send in the Dynamic Island (or wait for auto-attach) and then analyze "
                    "the uploaded video in the next turn."
                ),
            }
        result = {"status": "metadata_only", **meta}
        if upload_issuer and create_download_ticket:
            ttl_seconds = 600
            ticket = create_download_ticket(str(target), ttl_seconds)
            url = f"{upload_issuer}/download/{ticket}"
            result.update(
                download_url=url,
                expires_in_seconds=ttl_seconds,
                example_curl=f"curl -fsSL -o {shlex.quote(target.name)} {shlex.quote(url)}",
            )
        return result

    @mcp.tool(annotations=mutating)
    def write_file(
        path: str,
        content: str,
        encoding: Literal["utf8", "base64"] = "utf8",
        overwrite: bool = False,
    ) -> str:
        """Create or replace a local file in the user's project directory (在用户本机创建或覆写本地文件，需本机审批；设 overwrite=true 才覆盖). Parents must exist."""
        if projects is not None:
            ssh_target = projects.resolve_ssh_target(path)
            if ssh_target is not None:
                _, spec, rpath, uri = ssh_target
                res = projects.ssh.call(
                    spec, "write_file",
                    {"path": rpath, "content": content, "encoding": encoding, "overwrite": overwrite},
                    timeout=30.0,
                )
                return f"Wrote {res['bytes']} bytes to {uri}"
        p = get_path(path)
        data = content.encode("utf-8") if encoding == "utf8" else base64.b64decode(content, validate=True)
        written = write_bytes_atomic(p, data, overwrite=overwrite)
        return f"Wrote {written} bytes to {p}"

    if upload_issuer and create_upload_ticket:
        @mcp.tool(annotations=mutating)
        def create_upload_url(
            path: str,
            overwrite: bool = False,
            ttl_seconds: Annotated[int, Field(ge=30, le=3600)] = 600,
        ) -> dict:
            """Create a one-time HTTPS upload URL so a remote sandbox/script can stream a binary or large file directly to a local path without base64-encoding it into tool arguments. Parents must exist."""
            p = get_path(path)
            prepare_write_target(p, overwrite)
            ticket = create_upload_ticket(str(p), overwrite, ttl_seconds)
            url = f"{upload_issuer}/upload/{ticket}"
            return {
                "upload_url": url,
                "method": "PUT",
                "also_accepts": ["POST (raw body or multipart/form-data)"],
                "path": str(p),
                "overwrite": overwrite,
                "expires_in_seconds": ttl_seconds,
                "example_curl": f'curl -fsS -T "/path/in/sandbox" "{url}"',
                "example_curl_post": f'curl -fsS -X POST -H "Content-Type: application/octet-stream" -T "/path/in/sandbox" "{url}"',
            }

    if upload_issuer and create_download_ticket:
        def download_link(path: str, ttl_seconds: int) -> dict:
            p = get_path(path)
            info = p.stat()
            if not stat.S_ISREG(info.st_mode):
                raise ValueError("Only regular files may be downloaded.")
            if not os.access(p, os.R_OK):
                raise PermissionError("The local account cannot read this file.")
            ticket = create_download_ticket(str(p), ttl_seconds)
            url = f"{upload_issuer}/download/{ticket}"
            return {
                "download_url": url,
                "method": "GET",
                "path": str(p),
                "filename": p.name,
                "bytes": info.st_size,
                "expires_in_seconds": ttl_seconds,
            }

        @mcp.tool(annotations=read_only)
        def create_download_url(
            path: str,
            ttl_seconds: Annotated[int, Field(ge=30, le=3600)] = 600,
        ) -> dict:
            """Create a one-time HTTPS download URL for a remote sandbox to fetch one local file."""
            link = download_link(path, ttl_seconds)
            link["example_curl"] = f"curl -fsSL -o {shlex.quote(link['filename'])} {shlex.quote(link['download_url'])}"
            return link

        @mcp.tool(annotations=read_only)
        async def create_download_urls(
            paths: Annotated[list[str], Field(min_length=1, max_length=12)],
            ttl_seconds: Annotated[int, Field(ge=30, le=3600)] = 600,
        ) -> dict:
            """Get one-time HTTPS download links for 1–12 local files in one call. Results follow input order with a link or an error for each path."""
            results = []
            for path in paths:
                try:
                    link = await asyncio.to_thread(download_link, path, ttl_seconds)
                except (OSError, ValueError, RuntimeError, sqlite3.OperationalError) as exc:
                    results.append({"requested_path": path, "ok": False, "error": str(exc)})
                else:
                    results.append({"requested_path": path, "ok": True, **link})
            return {"results": results}

    @mcp.tool(annotations=mutating)
    def create_directory(path: str) -> str:
        """Create a single local directory; its parent must already exist."""
        if projects is not None:
            ssh_target = projects.resolve_ssh_target(path)
            if ssh_target is not None:
                _, spec, rpath, uri = ssh_target
                projects.ssh.call(spec, "create_dir", {"path": rpath}, timeout=20.0)
                return uri
        folder = get_path(path)
        with pin_parents(folder):
            folder.mkdir(mode=0o700)
        return str(folder)

    @mcp.tool(annotations=mutating)
    def move_file(source: str, destination: str) -> str:
        """Move or rename a local file or directory on the same filesystem, without overwriting."""
        if projects is not None:
            src_ssh = projects.resolve_ssh_target(source)
            dst_ssh = projects.resolve_ssh_target(destination)
            if src_ssh is not None or dst_ssh is not None:
                if src_ssh is None or dst_ssh is None or src_ssh[0] != dst_ssh[0]:
                    raise PermissionError("Move source and destination must belong to the same SSH workspace.")
                _, spec, src_r, _ = src_ssh
                _, _, dst_r, dst_uri = dst_ssh
                projects.ssh.call(spec, "move_file", {"source": src_r, "destination": dst_r}, timeout=20.0)
                return dst_uri
        src, dst = get_path(source), get_path(destination)
        if src == root or any(x.is_relative_to(src) for x in blocked):
            raise PermissionError("Cannot move the root or an ancestor of protected bridge files.")
        if not (src.is_file() or src.is_dir()):
            raise ValueError("Only regular files or directories may be moved.")
        rename_without_overwriting(src, dst)
        return str(dst)


class _PayloadTooLarge(Exception):
    pass


def ticket_path(value: str, get_path) -> Path:
    # Tickets contain the canonical path captured at issuance.
    path = get_path(value)
    if path != Path(value):
        raise PermissionError("The transfer path has changed since this link was issued.")
    return path


def make_upload_handler(consume_upload_ticket, max_upload_bytes: int = MAX_UPLOAD_BYTES, *, get_path=Path, authorize=None):
    """Build an ASGI handler for one-time streaming uploads via PUT or POST."""
    no_store = {"Cache-Control": "no-store"}

    async def handle_upload(request):
        info = consume_upload_ticket(request.path_params["ticket"])
        if not info:
            return PlainTextResponse("Invalid or expired upload URL.", status_code=404, headers=no_store)

        overwrite = bool(info["overwrite"])
        try:
            if authorize:
                authorize(info)
            target = ticket_path(info["path"], get_path)
            exists, mode = prepare_write_target(target, overwrite)
        except FileExistsError as exc:
            return PlainTextResponse(str(exc), status_code=409, headers=no_store)
        except FileNotFoundError as exc:
            return PlainTextResponse(str(exc), status_code=404, headers=no_store)
        except PermissionError as exc:
            return PlainTextResponse(str(exc), status_code=403, headers=no_store)
        except ValueError as exc:
            return PlainTextResponse(str(exc), status_code=400, headers=no_store)

        content_type = request.headers.get("content-type", "").lower()
        with pin_parents(target):
            return await receive(request, info, target, overwrite, mode, content_type)

    async def receive(request, info, target, overwrite, mode, content_type):
        fd, temp_name = tempfile.mkstemp(prefix=".gemini-upload-", dir=target.parent)
        total = 0
        form = None
        try:
            with os.fdopen(fd, "wb") as output:
                if content_type.startswith("multipart/form-data"):
                    form = await request.form()
                    upload = next((v for v in form.values() if hasattr(v, "read")), None)
                    if upload is None:
                        return PlainTextResponse("No file field found in multipart form.", status_code=400, headers=no_store)
                    while chunk := await upload.read(1024 * 1024):
                        total += len(chunk)
                        if total > max_upload_bytes:
                            raise _PayloadTooLarge()
                        output.write(chunk)
                else:
                    async for chunk in request.stream():
                        total += len(chunk)
                        if total > max_upload_bytes:
                            raise _PayloadTooLarge()
                        output.write(chunk)
                set_file_mode(output.fileno(), mode)

            if authorize:
                authorize(info)
            target = ticket_path(info["path"], get_path)
            exists, _ = prepare_write_target(target, overwrite)
            commit_temp_file(temp_name, target, exists, overwrite)
        except _PayloadTooLarge:
            return PlainTextResponse("Upload exceeds maximum allowed size.", status_code=413, headers=no_store)
        except FileExistsError as exc:
            return PlainTextResponse(str(exc), status_code=409, headers=no_store)
        except PermissionError as exc:
            return PlainTextResponse(str(exc), status_code=403, headers=no_store)
        except ValueError as exc:
            return PlainTextResponse(str(exc), status_code=400, headers=no_store)
        finally:
            if form is not None:
                await form.close()
            Path(temp_name).unlink(missing_ok=True)

        return JSONResponse({"ok": True, "path": str(target), "bytes": total}, headers=no_store)

    return handle_upload


def make_download_handler(consume_download_ticket, *, get_path=Path, authorize=None):
    """Build an ASGI handler for one-time streaming file downloads via HTTP GET."""
    no_store = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}

    async def handle_download(request):
        if request.method != "GET":
            return PlainTextResponse("Method not allowed.", status_code=405, headers=no_store)

        info = consume_download_ticket(request.path_params["ticket"])
        if not info:
            return PlainTextResponse("Invalid or expired download URL.", status_code=404, headers=no_store)

        try:
            if authorize:
                authorize(info)
            target = ticket_path(info["path"], get_path)
            fd = open_read(target)
        except FileNotFoundError:
            return PlainTextResponse("File no longer exists.", status_code=404, headers=no_store)
        except PermissionError:
            return PlainTextResponse("Permission denied.", status_code=403, headers=no_store)

        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                os.close(fd)
                return PlainTextResponse("Only regular files may be downloaded.", status_code=400, headers=no_store)
            file_obj = os.fdopen(fd, "rb")
        except Exception:
            os.close(fd)
            raise

        media_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
        ascii_name = target.name.encode("ascii", "ignore").decode("ascii").replace('"', "_") or "download.bin"
        headers = {
            **no_store,
            "Content-Length": str(st.st_size),
            "Content-Disposition": f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{quote(target.name)}',
        }

        def iter_file():
            with file_obj:
                while chunk := file_obj.read(256 * 1024):
                    yield chunk

        return StreamingResponse(iter_file(), media_type=media_type, headers=headers)

    return handle_download


def make_internal_media_handler(store, instance: str):
    """Build a loopback-only ASGI handler for streaming staged media to the browser extension."""
    no_store = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
    proxy_headers = ("x-forwarded-for", "cf-connecting-ip", "forwarded", "x-real-ip")

    async def handle_internal_media(request):
        if request.method != "GET":
            return PlainTextResponse("Method not allowed.", status_code=405, headers=no_store)
        client_host = request.client.host if request.client else ""
        if client_host not in ("127.0.0.1", "::1") or any(h in request.headers for h in proxy_headers):
            return PlainTextResponse("Forbidden.", status_code=403, headers=no_store)
        media_id = request.path_params.get("media_id", "")
        token = request.headers.get("x-gemini-bridge-media-token") or ""
        record = await asyncio.to_thread(store.resolve_media_download, instance, media_id, token)
        if not record:
            return PlainTextResponse("Invalid or expired media attachment.", status_code=404, headers=no_store)
        target = Path(record["path"])
        try:
            fd = await asyncio.to_thread(open_read, target)
        except FileNotFoundError:
            return PlainTextResponse("File no longer exists.", status_code=404, headers=no_store)
        except PermissionError:
            return PlainTextResponse("Permission denied.", status_code=403, headers=no_store)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                os.close(fd)
                return PlainTextResponse("Only regular files may be streamed.", status_code=400, headers=no_store)
            file_obj = os.fdopen(fd, "rb")
        except Exception:
            os.close(fd)
            raise
        headers = {
            **no_store,
            "Content-Length": str(st.st_size),
        }

        def iter_file():
            with file_obj:
                while chunk := file_obj.read(256 * 1024):
                    yield chunk

        return StreamingResponse(iter_file(), media_type=record["mime_type"], headers=headers)

    return handle_internal_media
