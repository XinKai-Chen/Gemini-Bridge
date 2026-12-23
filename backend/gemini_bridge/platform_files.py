"""Filesystem primitives shared by project editing, transfers and search."""
from contextlib import ExitStack, contextmanager
import os
from pathlib import Path, PureWindowsPath
import re
import time


_WINDOWS_ADMIN_SHARE_RE = re.compile(r"^(?:IPC|ADMIN|PRINT|FAX|[A-Za-z])\$$", re.IGNORECASE)
_UNC_ANCHOR_RE = re.compile(r"^\\\\([^\\/?*\"<>|\x00-\x1f]+)\\([^\\/?*\"<>|\x00-\x1f]+)\\$")


def unc_anchor(value) -> str | None:
    """Return normalized Windows UNC share anchor (\\\\host\\share\\) if valid, else None."""
    text = str(value)
    if not text.startswith(("\\\\", "//")):
        return None
    anchor = PureWindowsPath(text).anchor
    match = _UNC_ANCHOR_RE.fullmatch(anchor)
    if not match:
        return None
    host, share = match.group(1), match.group(2)
    if (host in (".", "?") or ":" in host
            or host.startswith((".", " ")) or host.endswith((".", " "))
            or share.startswith((".", " ")) or share.endswith((".", " "))
            or _WINDOWS_ADMIN_SHARE_RE.fullmatch(share)):
        return None
    return anchor


def is_unc_path(value) -> bool:
    return unc_anchor(value) is not None


def mapped_drive_unc_anchor(drive: str) -> str | None:
    """Resolve a Windows mapped network drive letter (e.g. 'Z:') to its UNC share anchor."""
    if os.name != "nt" or not re.fullmatch(r"[A-Za-z]:", drive):
        return None
    try:
        import win32wnet
        remote = win32wnet.WNetGetConnection(drive)
    except Exception:
        return None
    return unc_anchor(remote) if remote else None


def is_network_path(value) -> bool:
    """Return True if value points to a Windows UNC path or mapped network drive."""
    if os.name != "nt":
        return False
    if unc_anchor(value) is not None:
        return True
    anchor = PureWindowsPath(str(value)).anchor
    if re.fullmatch(r"[A-Za-z]:\\", anchor):
        try:
            import win32file
            return win32file.GetDriveType(anchor) == 4
        except Exception:
            return False
    return False


def git_safe_directory_args(checkout) -> list[str]:
    """Return scoped `-c safe.directory=...` args for Windows network/Samba checkouts."""
    if not is_network_path(checkout):
        return []
    text = str(checkout).replace("\\", "/")
    if unc_anchor(checkout) is not None:
        normalized = "//" + text.lstrip("/").rstrip("/")
        return ["-c", f"safe.directory=%(prefix)/{normalized}", "-c", f"safe.directory={normalized}"]
    normalized = text.rstrip("/")
    if re.fullmatch(r"[A-Za-z]:", normalized):
        normalized += "/"
    return ["-c", f"safe.directory={normalized}"]


def validate_windows_path(value, *, allow_unc: bool = True):
    path = PureWindowsPath(value)
    if path.anchor:
        is_drive = bool(re.fullmatch(r"[A-Za-z]:\\", path.anchor))
        is_valid_unc = allow_unc and unc_anchor(value) is not None
        if not is_drive and not is_valid_unc:
            raise PermissionError("Use a local drive path, a Samba/UNC share path, or a project-relative path.")
    parts = path.parts[1:] if path.anchor else path.parts
    for part in parts:
        device = part.split(".", 1)[0].rstrip(" ").upper()
        if (part.endswith((" ", ".")) or re.search(r'[<>:"|?*\x00-\x1f]', part)
                or re.fullmatch(r"CON|NUL|PRN|AUX|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³]", device)):
            raise PermissionError("Reserved or ambiguous Windows path.")


def check_reparse(path):
    for part in (*reversed(path.parents), path):
        try:
            info = part.lstat()
        except FileNotFoundError:
            break
        if info.st_file_attributes & 0x400:
            raise PermissionError("Links and junctions are outside the file tool boundary.")


def _open_handle(path, *, directory):
    import ctypes
    import ntsecuritycon
    import pywintypes
    import win32con
    import win32file

    access = ntsecuritycon.FILE_READ_ATTRIBUTES if directory else win32con.GENERIC_READ
    sharing = win32con.FILE_SHARE_READ | win32con.FILE_SHARE_WRITE
    if not directory:
        sharing |= win32con.FILE_SHARE_DELETE
    flags = win32file.FILE_FLAG_OPEN_REPARSE_POINT | win32con.FILE_FLAG_BACKUP_SEMANTICS
    try:
        handle = win32file.CreateFile(str(path), access, sharing, None, win32con.OPEN_EXISTING, flags, None)
    except pywintypes.error as exc:
        raise ctypes.WinError(exc.winerror) from exc
    try:
        attrs = win32file.GetFileInformationByHandle(handle)[0]
        if attrs & 0x400 or bool(attrs & 0x10) != directory:
            raise PermissionError("Expected an ordinary local directory or file.")
        return handle
    except BaseException:
        handle.Close()
        raise


@contextmanager
def pin_parents(path, *, include_leaf=False):
    with ExitStack() as stack:
        if os.name == "nt":
            validate_windows_path(path)
            folders = list(reversed(Path(path).parents))
            if include_leaf:
                folders.append(path)
            for folder in folders:
                handle = _open_handle(folder, directory=True)
                stack.callback(handle.Close)
        yield


def open_read(path):
    if os.name != "nt":
        return os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    import msvcrt
    with pin_parents(path):
        handle = _open_handle(path, directory=False)
        return msvcrt.open_osfhandle(handle.Detach(), os.O_RDONLY | os.O_BINARY)


def set_file_mode(fd, mode):
    if os.name != "nt":
        os.fchmod(fd, mode)


def windows_move(source, target, overwrite):
    # CPython implements rename and replace with MoveFileExW, flags 0 or REPLACE_EXISTING.
    with pin_parents(source), pin_parents(target):
        for attempt in range(6):
            check_reparse(Path(source))
            check_reparse(Path(target))
            try:
                (os.replace if overwrite else os.rename)(source, target)
                return
            except PermissionError as exc:
                if attempt == 5 or exc.winerror not in (5, 32, 33):
                    raise
                time.sleep(.03 * (attempt + 1))
