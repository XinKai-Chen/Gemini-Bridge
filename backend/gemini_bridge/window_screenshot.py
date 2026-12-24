"""仅捕获 Windows 上经审批的单个顶层窗口。"""

import asyncio
import ctypes
import functools
import io
import json
import re
import subprocess
import sys
import time
import uuid
from ctypes import wintypes
from pathlib import Path
from typing import Annotated

from mcp.types import CallToolResult, TextContent, ToolAnnotations
from pydantic import Field

from .i18n import load_ui_lang_pref, resolve_lang, t

WINDOW_SCREENSHOT = "window_screenshot"
LIST_WINDOWS = "list_windows"
MAX_IMAGE_BYTES = 4 * 1024 * 1024
DOWNLOAD_TTL = 900
CAPTURE_TIMEOUT = 8
MAX_WINDOW_DIMENSION = 8192
MAX_WINDOW_PIXELS = 36_000_000
_VALID_TITLE_RE = re.compile(r"^[^\x00-\x1f\x7f]+$")


@functools.lru_cache(maxsize=1)
def _win32_kernel32():
    dll = ctypes.WinDLL("kernel32", use_last_error=True)
    dll.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    dll.OpenProcess.restype = wintypes.HANDLE
    dll.QueryFullProcessImageNameW.argtypes = (
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD),
    )
    dll.QueryFullProcessImageNameW.restype = wintypes.BOOL
    dll.CloseHandle.argtypes = (wintypes.HANDLE,)
    dll.CloseHandle.restype = wintypes.BOOL
    return dll


@functools.lru_cache(maxsize=1)
def _win32_user32():
    dll = ctypes.WinDLL("user32", use_last_error=True)
    dll.GetShellWindow.argtypes = ()
    dll.GetShellWindow.restype = wintypes.HWND
    dll.SetThreadDpiAwarenessContext.argtypes = (ctypes.c_void_p,)
    dll.SetThreadDpiAwarenessContext.restype = ctypes.c_void_p
    dll.PrintWindow.argtypes = (wintypes.HWND, wintypes.HDC, wintypes.UINT)
    dll.PrintWindow.restype = wintypes.BOOL
    return dll


@functools.lru_cache(maxsize=1)
def _win32_dwmapi():
    dll = ctypes.WinDLL("dwmapi", use_last_error=True)
    dll.DwmGetWindowAttribute.argtypes = (wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD)
    dll.DwmGetWindowAttribute.restype = ctypes.c_long
    return dll


def _is_visible_top_level_window(hwnd):
    import win32gui

    user32 = _win32_user32()
    if (hwnd in (win32gui.GetDesktopWindow(), user32.GetShellWindow())
            or not win32gui.IsWindowVisible(hwnd) or win32gui.IsIconic(hwnd)):
        return False
    cloaked = wintypes.DWORD()
    dwmapi = _win32_dwmapi()
    if dwmapi.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked)) == 0 and cloaked.value:
        return False
    return True


def _process_basename(pid):
    if not pid:
        return None
    kernel32 = _win32_kernel32()
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        size = wintypes.DWORD(1024)
        buf = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(size)):
            return None
        return Path(buf.value).name or None
    finally:
        kernel32.CloseHandle(handle)


def _window_identity(hwnd, title):
    import win32gui
    import win32process

    if not _is_visible_top_level_window(hwnd) or win32gui.GetWindowText(hwnd) != title:
        return None
    thread_id, pid = win32process.GetWindowThreadProcessId(hwnd)
    return hwnd, thread_id, pid, win32gui.GetClassName(hwnd)


def enumerate_windows(*, query=None, limit=40):
    import pywintypes
    import win32gui
    import win32process

    discovered = []

    def visit(hwnd, _):
        try:
            if not _is_visible_top_level_window(hwnd):
                return True
            title = win32gui.GetWindowText(hwnd)
            if not title or not title.strip() or not _VALID_TITLE_RE.fullmatch(title):
                return True
            left, top, right, bottom = win32gui.GetWindowRect(hwnd)
            width, height = right - left, bottom - top
            if not (0 < width <= MAX_WINDOW_DIMENSION and 0 < height <= MAX_WINDOW_DIMENSION
                    and width * height <= MAX_WINDOW_PIXELS):
                return True
            _, pid = win32process.GetWindowThreadProcessId(hwnd)
            process_name = _process_basename(pid)
        except pywintypes.error:
            return True  # 窗口可能在枚举过程中关闭。
        discovered.append({
            "title": title,
            "process_name": process_name,
            "width": width,
            "height": height,
        })
        return True

    win32gui.EnumWindows(visit, None)
    title_counts = {}
    for item in discovered:
        title_counts[item["title"]] = title_counts.get(item["title"], 0) + 1
    needle = query.casefold() if query else None
    filtered = []
    for item in discovered:
        if needle and needle not in item["title"].casefold() and needle not in (item["process_name"] or "").casefold():
            continue
        filtered.append({**item, "unique_title": title_counts[item["title"]] == 1})
    return {
        "windows": filtered[:limit],
        "total": len(filtered),
        "truncated": len(filtered) > limit,
    }


def find_window(title, *, lang=None):
    import pywintypes
    import win32gui

    matches = []

    def visit(hwnd, _):
        try:
            identity = _window_identity(hwnd, title)
        except pywintypes.error:
            return True  # 窗口可能在枚举过程中关闭。
        if identity is not None:
            matches.append(identity)
        return True

    win32gui.EnumWindows(visit, None)
    if len(matches) != 1:
        raise ValueError(t("screenshot.window_required", lang=lang))
    return matches[0]


def _capture(title, identity, *, lang=None):
    import win32con
    import win32gui
    import win32ui
    from PIL import Image

    user32 = _win32_user32()
    user32.SetThreadDpiAwarenessContext(-4)

    hwnd = identity[0]
    if find_window(title, lang=lang) != identity:
        raise ValueError(t("screenshot.window_changed", lang=lang))
    left, top, right, bottom = win32gui.GetWindowRect(hwnd)
    width, height = right - left, bottom - top
    if not (0 < width <= MAX_WINDOW_DIMENSION and 0 < height <= MAX_WINDOW_DIMENSION
            and width * height <= MAX_WINDOW_PIXELS):
        raise ValueError(t("screenshot.unsupported_size", lang=lang))

    screen_handle = win32gui.GetDC(0)
    if not screen_handle:
        raise OSError(t("screenshot.no_device_context", lang=lang))
    source_dc = memory_dc = bitmap = previous = None
    try:
        # 仅使用屏幕设备创建兼容位图，像素由目标窗口渲染。
        source_dc = win32ui.CreateDCFromHandle(screen_handle)
        memory_dc = source_dc.CreateCompatibleDC()
        bitmap = win32ui.CreateBitmap()
        bitmap.CreateCompatibleBitmap(source_dc, width, height)
        previous = memory_dc.SelectObject(bitmap)
        memory_dc.PatBlt((0, 0), (width, height), win32con.BLACKNESS)
        print("print_window", file=sys.stderr, flush=True)
        if not user32.PrintWindow(hwnd, memory_dc.GetSafeHdc(), 2):
            raise OSError(t("screenshot.cannot_render", lang=lang))
        print("encode_png", file=sys.stderr, flush=True)
        if find_window(title, lang=lang) != identity:
            raise ValueError(t("screenshot.changed_during_capture", lang=lang))
        pixels = bitmap.GetBitmapBits(True)
        stride = (width * 4 + 3) & ~3
        if len(pixels) != stride * height:
            raise OSError(t("screenshot.unsupported_bitmap", lang=lang))
    finally:
        if previous is not None:
            memory_dc.SelectObject(previous)
        if memory_dc is not None:
            memory_dc.DeleteDC()
        if bitmap is not None and bitmap.GetHandle():
            win32gui.DeleteObject(bitmap.GetHandle())
        win32gui.ReleaseDC(0, screen_handle)

    # GetBitmapBits 返回的设备相关位图行按从上到下排列。
    image = Image.frombytes("RGB", (width, height), pixels, "raw", "BGRX", stride, 1)
    if not image.getbbox():
        raise OSError(t("screenshot.black_image", lang=lang))
    for limit in (1920, 1280, 960):
        image.thumbnail((limit, limit))
        output = io.BytesIO()
        image.save(output, format="PNG", compress_level=1)
        if output.tell() <= MAX_IMAGE_BYTES:
            return output.getvalue()
    raise OSError(t("screenshot.image_too_large", lang=lang))


def capture_window(title, identity, *, lang=None):
    # 每次启动独立进程，超时可终止 PrintWindow。只重试一次，并重新验证同一窗口。
    command = [sys.executable, "-m", __name__, json.dumps([title, identity, lang])]
    for attempt in range(2):
        try:
            result = subprocess.run(
                command, capture_output=True, timeout=CAPTURE_TIMEOUT,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except subprocess.TimeoutExpired as exc:
            if attempt == 0:
                continue
            stages = (exc.stderr or b"").splitlines()
            if b"encode_png" in stages:
                detail = t("screenshot.timeout_encode", lang=lang)
            elif b"print_window" in stages:
                detail = t("screenshot.timeout_render", lang=lang)
            else:
                detail = t("screenshot.timeout_init", lang=lang)
            raise TimeoutError(t("screenshot.timeout", lang=lang, seconds=CAPTURE_TIMEOUT, detail=detail)) from exc
        if result.returncode or not result.stdout.startswith(b"\x89PNG\r\n\x1a\n"):
            lines = result.stderr.decode("utf-8", "replace").splitlines()
            error = next((line for line in reversed(lines) if line not in {"print_window", "encode_png"}), "")
            raise OSError(error[:400] or t("screenshot.cannot_capture", lang=lang))
        return result.stdout


def register_window_screenshot(ctx):
    from .permission_scope import Scope

    output = ctx.state.resolve() / "window-captures"

    def cleanup():
        now = time.time()
        with ctx.mcp.permissions.store.tx() as db:
            db.execute("DELETE FROM window_captures WHERE expires <= ?", (now,))
        cutoff = now - DOWNLOAD_TTL
        for path in output.glob("window-*.png"):
            try:
                if path.stat().st_mtime < cutoff:
                    path.unlink(missing_ok=True)
            except OSError:
                continue

    @ctx.mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=True))
    async def list_windows(
        query: Annotated[str | None, Field(min_length=1, max_length=256)] = None,
        limit: Annotated[int, Field(ge=1, le=100)] = 40,
        project: str | None = None,
    ) -> CallToolResult:
        """列出当前可见且未最小化的 Windows 顶层窗口标题与进程名，便于传入 window_screenshot。List visible, non-minimized Windows top-level windows (title, process_name, dimensions, unique_title) before calling window_screenshot. Optional case-insensitive query filters by title or process name."""
        summary = await asyncio.to_thread(enumerate_windows, query=query, limit=limit)
        return CallToolResult(
            structuredContent=summary,
            content=[TextContent(type="text", text=json.dumps(summary, ensure_ascii=False))],
        )

    @ctx.mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=True))
    async def window_screenshot(
        window_title: Annotated[str, Field(min_length=1, max_length=512, pattern=r"^[^\x00-\x1f\x7f]+$")],
        project: str | None = None,
    ) -> CallToolResult:
        """截取指定 Windows 窗口并返回文件信息（可先调用 list_windows 获取准确标题）。Capture a unique visible Windows window by exact title. Call list_windows first if unsure of the exact title. Pass screenshot_path directly to read_image. If pending, get the path from approval_status after approval."""
        cid, scope, _ = ctx.current_call()
        await asyncio.to_thread(cleanup)
        lang = resolve_lang(load_ui_lang_pref(ctx.state))
        data = await asyncio.to_thread(capture_window, window_title, scope.window_identity, lang=lang)
        output.mkdir(mode=0o700, parents=True, exist_ok=True)
        target = output / f"window-upright-{uuid.uuid4().hex}.png"
        await asyncio.to_thread(ctx.write_bytes, target, data, False)
        ticket = ctx.auth.create_download_ticket(str(target), DOWNLOAD_TTL)
        with ctx.mcp.permissions.store.tx() as db:
            db.execute("INSERT INTO window_captures VALUES (?, ?, ?, ?)",
                       (str(target), cid, scope.project, time.time() + DOWNLOAD_TTL))
        summary = {
            "window_title": window_title,
            "screenshot_path": str(target),
            "download_url": f"{ctx.auth.issuer}/download/{ticket}",
            "expires_in_seconds": DOWNLOAD_TTL,
            "mime_type": "image/png",
        }
        return CallToolResult(
            structuredContent=summary,
            content=[TextContent(type="text", text=json.dumps(summary, ensure_ascii=False))],
        )

    def resolve(resolver, cid, action, args):
        project, _, _ = resolver.select(args.get("project"))
        title = args["window_title"]
        identity = find_window(title, lang=resolver.store.language())
        # Preserve the old fingerprint for approvals queued before localization.
        return Scope(project, ("read",), [], f"截取 Windows 窗口「{title}」并将图片返回给 Gemini。",
                     window_identity=identity, impact_key="screenshot.impact", impact_args={"title": title})

    def resolve_image(resolver, cid, action, args):
        ssh_target = (
            resolver.projects.resolve_ssh_target(args["path"])
            if callable(getattr(resolver.projects, "resolve_ssh_target", None))
            else None
        )
        if ssh_target is not None:
            project, spec, _, target_uri = ssh_target
            return Scope(
                project,
                ("read",),
                [target_uri],
                action,
                checkout=spec["root"],
                impact_key="approval.impact.read_image",
            )
        path = Path(args["path"])
        if path.parent != output or not re.fullmatch(r"window-upright-[0-9a-f]{32}[.]png", path.name):
            target = resolver.projects.file_path(args["path"])
            return resolver.target_scope(
                None, ("read",), [target], action, impact_key="approval.impact.read_image",
            )
        with resolver.store.tx() as db:
            capture = db.execute(
                "SELECT project FROM window_captures WHERE path=? AND cid=? AND expires>?",
                (str(output / path.name), cid, time.time()),
            ).fetchone()
        if not capture:
            raise PermissionError(t("screenshot.expired_or_wrong_connection", directory=resolver.store.directory))
        try:
            current = path.resolve(strict=True)
        except FileNotFoundError as exc:
            raise FileNotFoundError(t("screenshot.path_changed", directory=resolver.store.directory)) from exc
        if current != path:
            raise PermissionError(t("screenshot.path_changed", directory=resolver.store.directory))
        project, _, _ = resolver.select(capture["project"])
        return Scope(project, ("read",), [str(output / path.name)], action, impact_key="approval.impact.read_image")

    def resolve_list(resolver, cid, action, args):
        project, _, _ = resolver.select(args.get("project"))
        return Scope(project, ("read",), [], "列出当前可见的 Windows 顶层窗口标题。",
                     impact_key="screenshot.list_impact")

    ctx.register_tools({"read_image"}, resolve_image)
    ctx.register_tools({LIST_WINDOWS}, resolve_list)
    ctx.register_tools({WINDOW_SCREENSHOT}, resolve, protects_publish={WINDOW_SCREENSHOT})
    ctx.generated_downloads(WINDOW_SCREENSHOT, output, core_permission="read")
    ctx.cleanup.append(cleanup)


if __name__ == "__main__":
    try:
        title, identity, lang = json.loads(sys.argv[1])
        sys.stdout.buffer.write(_capture(title, tuple(identity), lang=lang))
    except (OSError, ValueError) as error:
        sys.stderr.buffer.write(str(error).encode("utf-8"))
        sys.exit(1)
