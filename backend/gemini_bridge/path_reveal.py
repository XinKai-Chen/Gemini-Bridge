"""Validate a local path in the service and reveal it from the desktop native host."""
import ctypes
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import stat
import subprocess
import sys
import uuid

from .i18n import t
from .platform_files import unc_anchor
from .settings import drive_roots_allowed, is_drive_root
from .ssh_transport import is_ssh_spec


class RevealError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def resolve_target(value, project_id, projects, *, account_access=False, directory=None):
    is_win_unc = os.name == "nt" and isinstance(value, str) and unc_anchor(value) is not None
    if (not isinstance(value, str) or not value.strip() or len(value) > 4096
            or any(ord(char) < 32 for char in value)
            or (value.startswith(("//", "\\")) and not is_win_unc)):
        raise RevealError("invalid_path", t("reveal.invalid_path", directory=directory))
    if re.match(r"^[A-Za-z][A-Za-z0-9+.-]*:", value):
        if os.name != "nt" or not re.match(r"^[A-Za-z]:[\\/]", value):
            raise RevealError("invalid_path", t("reveal.local_only", directory=directory))
    if os.name != "nt" and PureWindowsPath(value).drive:
        raise RevealError("invalid_path", t("reveal.os_mismatch", directory=directory))
    registry = projects.config
    entries = {name: spec for name, spec in registry["projects"].items() if not is_ssh_spec(spec)}
    if not account_access and not drive_roots_allowed(directory):
        entries = {name: spec for name, spec in entries.items() if not is_drive_root(spec["root"])}
    if project_id is not None and (not isinstance(project_id, str) or project_id not in entries):
        raise RevealError("invalid_path", t("reveal.invalid_workspace", directory=directory))
    def _resolve_in_root(raw_path, root_path):
        candidate_path = root_path / raw_path if root_path is not None else raw_path
        try:
            resolved = projects.guard(str(candidate_path))
        except (ValueError, OSError, RuntimeError) as exc:
            raise RevealError("invalid_path", t("reveal.protected_path", directory=directory)) from exc
        if any(resolved.is_relative_to(p) for p in private):
            raise RevealError("invalid_path", t("reveal.credentials", directory=directory))
        if not account_access:
            roots = [root_path] if root_path is not None else [Path(entry["root"]) for entry in entries.values()]
            if not any(resolved.is_relative_to(root) for root in roots):
                raise RevealError("outside_workspace", t("reveal.outside_workspace", directory=directory))
        try:
            st_mode = resolved.stat().st_mode
        except (FileNotFoundError, NotADirectoryError) as exc:
            raise RevealError("not_found", t("reveal.not_found", directory=directory)) from exc
        except OSError as exc:
            raise RevealError("invalid_path", t("reveal.inaccessible", directory=directory)) from exc
        if stat.S_ISREG(st_mode):
            kind = "file"
        elif stat.S_ISDIR(st_mode):
            kind = "directory"
        else:
            raise RevealError("invalid_path", t("reveal.regular_only", directory=directory))
        return {"path": str(resolved), "kind": kind}

    home = Path.home().resolve()
    private = tuple(
        p.resolve() for p in (
            home / ".config", home / ".ssh", home / ".gnupg", home / ".aws",
            home / ".kube", home / ".mozilla", home / ".codex/auth.json",
            home / ".local/state/gemini-bridge", home / "snap/firefox/common/.mozilla",
        )
    )
    path = Path(value)
    if path.is_absolute():
        return _resolve_in_root(path, None)

    primary_id = project_id or registry["default"]
    entry = entries.get(primary_id)
    if not entry:
        raise RevealError("outside_workspace", t("reveal.select_workspace", directory=directory))
    try:
        return _resolve_in_root(path, Path(entry["root"]))
    except RevealError as primary_err:
        if primary_err.code != "not_found" or len(entries) <= 1:
            raise
        # 若当前选中的工作区里不存在该相对路径，顺手检查其他已登记工作区：仅唯一命中时自动定位
        matches = []
        for other_id, other_entry in entries.items():
            if other_id == primary_id:
                continue
            try:
                matches.append(_resolve_in_root(path, Path(other_entry["root"])))
            except RevealError:
                continue
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise RevealError("not_found", t("reveal.ambiguous_path", directory=directory)) from primary_err
        raise


def desktop_available():
    if sys.platform == "win32":
        return (Path(os.environ.get("SystemRoot", "")) / "explorer.exe").is_file()
    if sys.platform == "darwin":
        return bool(shutil.which("open"))
    return (sys.platform.startswith("linux") and bool(os.getenv("DISPLAY") or os.getenv("WAYLAND_DISPLAY"))
            and bool(shutil.which("gdbus") or shutil.which("xdg-open")))


def picker_available():
    if sys.platform == "win32":
        return desktop_available()
    if sys.platform == "darwin":
        return bool(shutil.which("osascript"))
    return (sys.platform.startswith("linux") and bool(os.getenv("DISPLAY") or os.getenv("WAYLAND_DISPLAY"))
            and bool(shutil.which("kdialog") or shutil.which("zenity")))


def _pick_directory_windows(initial_path=None, *, title=None, directory=None):
    class _GUID(ctypes.Structure):
        _fields_ = [
            ("Data1", ctypes.c_uint32),
            ("Data2", ctypes.c_uint16),
            ("Data3", ctypes.c_uint16),
            ("Data4", ctypes.c_ubyte * 8),
        ]

    def _guid(value):
        return _GUID.from_buffer_copy(uuid.UUID(value).bytes_le)

    def _method(obj_ptr, index, restype, *argtypes):
        vtable = ctypes.cast(obj_ptr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
        return ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(vtable[index])

    ole32 = ctypes.WinDLL("ole32")
    shell32 = ctypes.WinDLL("shell32")
    ole32.CoInitializeEx.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    ole32.CoInitializeEx.restype = ctypes.c_long
    ole32.CoUninitialize.argtypes = []
    ole32.CoUninitialize.restype = None
    ole32.CoCreateInstance.argtypes = [
        ctypes.POINTER(_GUID), ctypes.c_void_p, ctypes.c_uint32,
        ctypes.POINTER(_GUID), ctypes.POINTER(ctypes.c_void_p),
    ]
    ole32.CoCreateInstance.restype = ctypes.c_long
    ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    ole32.CoTaskMemFree.restype = None
    shell32.SHCreateItemFromParsingName.argtypes = [
        ctypes.c_wchar_p, ctypes.c_void_p, ctypes.POINTER(_GUID), ctypes.POINTER(ctypes.c_void_p),
    ]
    shell32.SHCreateItemFromParsingName.restype = ctypes.c_long

    clsid_file_open_dialog = _guid("{DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7}")
    iid_file_open_dialog = _guid("{D57C7288-D4AD-4768-BE02-9D969532D960}")
    iid_shell_item = _guid("{43826D1E-E718-42EE-BC55-A1E261C37BFE}")
    coinit_sta = 0x2 | 0x4
    clsctx_inproc = 0x1
    fos_pick_folders = 0x20
    fos_force_filesystem = 0x40
    fos_path_must_exist = 0x800
    sigdn_filesyspath = 0x80058000
    hr_cancelled = 0x800704C7

    hr_init = ole32.CoInitializeEx(None, coinit_sta)
    should_uninit = hr_init in (0, 1)
    dialog = ctypes.c_void_p()
    result_item = ctypes.c_void_p()
    init_item = ctypes.c_void_p()
    psz_path = ctypes.c_void_p()
    try:
        hr = ole32.CoCreateInstance(
            ctypes.byref(clsid_file_open_dialog), None, clsctx_inproc,
            ctypes.byref(iid_file_open_dialog), ctypes.byref(dialog),
        )
        if hr < 0 or not dialog.value:
            raise RevealError("unavailable", t("workspace.picker_failed", directory=directory))

        options = ctypes.c_uint32(0)
        _method(dialog, 10, ctypes.c_long, ctypes.POINTER(ctypes.c_uint32))(dialog, ctypes.byref(options))
        hr = _method(dialog, 9, ctypes.c_long, ctypes.c_uint32)(
            dialog, options.value | fos_pick_folders | fos_force_filesystem | fos_path_must_exist,
        )
        if hr < 0:
            raise RevealError("unavailable", t("workspace.picker_failed", directory=directory))

        if title:
            _method(dialog, 17, ctypes.c_long, ctypes.c_wchar_p)(dialog, str(title))

        if initial_path:
            candidate = Path(initial_path)
            start_dir = candidate if candidate.is_dir() else (candidate.parent if candidate.parent.is_dir() else None)
            if start_dir is not None:
                hr_item = shell32.SHCreateItemFromParsingName(
                    str(start_dir), None, ctypes.byref(iid_shell_item), ctypes.byref(init_item),
                )
                if hr_item >= 0 and init_item.value:
                    _method(dialog, 12, ctypes.c_long, ctypes.c_void_p)(dialog, init_item)

        hr_show = _method(dialog, 3, ctypes.c_long, ctypes.c_void_p)(dialog, None)
        if (hr_show & 0xFFFFFFFF) == hr_cancelled:
            return None
        if hr_show < 0:
            raise RevealError("unavailable", t("workspace.picker_failed", directory=directory))

        hr_res = _method(dialog, 20, ctypes.c_long, ctypes.POINTER(ctypes.c_void_p))(dialog, ctypes.byref(result_item))
        if hr_res < 0 or not result_item.value:
            raise RevealError("unavailable", t("workspace.picker_failed", directory=directory))

        hr_name = _method(result_item, 5, ctypes.c_long, ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p))(
            result_item, sigdn_filesyspath, ctypes.byref(psz_path),
        )
        if hr_name < 0 or not psz_path.value:
            raise RevealError("unavailable", t("workspace.picker_failed", directory=directory))
        selected = ctypes.wstring_at(psz_path.value).strip()
        return str(Path(selected)) if selected else None
    except RevealError:
        raise
    except OSError as exc:
        raise RevealError("unavailable", t("workspace.picker_failed", directory=directory)) from exc
    finally:
        if psz_path.value:
            ole32.CoTaskMemFree(psz_path)
        for ptr in (result_item, init_item, dialog):
            if ptr.value:
                _method(ptr, 2, ctypes.c_ulong)(ptr)
        if should_uninit:
            ole32.CoUninitialize()


def _pick_directory_linux(initial_path=None, *, title=None, directory=None):
    kdialog = shutil.which("kdialog")
    zenity = shutil.which("zenity")
    desktop = os.getenv("XDG_CURRENT_DESKTOP", "").lower()
    prefer_kde = "kde" in desktop or "plasma" in desktop
    candidates = (("kdialog", kdialog), ("zenity", zenity)) if prefer_kde else (("zenity", zenity), ("kdialog", kdialog))
    tool = next(((name, binary) for name, binary in candidates if binary), None)
    if tool is None:
        raise RevealError("unavailable", t("workspace.picker_unavailable", directory=directory))

    start_dir = None
    if initial_path:
        candidate = Path(initial_path)
        if candidate.is_dir():
            start_dir = str(candidate)
        elif candidate.parent.is_dir():
            start_dir = str(candidate.parent)
    if not start_dir:
        start_dir = str(Path.home())

    tool_name, binary = tool
    if tool_name == "kdialog":
        argv = [binary, "--getexistingdirectory", start_dir]
        if title:
            argv += ["--title", str(title)]
    else:
        argv = [binary, "--file-selection", "--directory", f"--filename={start_dir.rstrip('/')}/"]
        if title:
            argv.append(f"--title={title}")

    try:
        result = subprocess.run(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            timeout=300,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RevealError("unavailable", t("workspace.picker_failed", directory=directory)) from exc

    if result.returncode == 0:
        selected = result.stdout.strip()
        return str(Path(selected)) if selected else None
    if result.returncode == 1:
        return None
    raise RevealError("unavailable", t("workspace.picker_failed", directory=directory))


def _pick_directory_macos(initial_path=None, *, title=None, directory=None):
    osascript = shutil.which("osascript")
    if not osascript:
        raise RevealError("unavailable", t("workspace.picker_unavailable", directory=directory))

    start_dir = ""
    if initial_path:
        candidate = Path(initial_path)
        if candidate.is_dir():
            start_dir = str(candidate)
        elif candidate.parent.is_dir():
            start_dir = str(candidate.parent)

    script = (
        "on run argv\n"
        "  set promptText to item 1 of argv\n"
        "  set defaultDir to item 2 of argv\n"
        "  if defaultDir is not \"\" then\n"
        "    set chosen to choose folder with prompt promptText default location (POSIX file defaultDir)\n"
        "  else\n"
        "    set chosen to choose folder with prompt promptText\n"
        "  end if\n"
        "  return POSIX path of chosen\n"
        "end run"
    )
    argv = [osascript, "-e", script, "--", str(title or ""), start_dir]
    try:
        result = subprocess.run(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            timeout=300,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RevealError("unavailable", t("workspace.picker_failed", directory=directory)) from exc

    if result.returncode == 0:
        selected = result.stdout.strip()
        return str(Path(selected)) if selected else None
    stderr_text = (result.stderr or "").strip()
    if result.returncode == 1 and ("-128" in stderr_text or "user canceled" in stderr_text.lower()):
        return None
    raise RevealError("unavailable", t("workspace.picker_failed", directory=directory))


def pick_directory(initial_path=None, *, directory=None):
    if not picker_available():
        raise RevealError("unavailable", t("workspace.picker_unavailable", directory=directory))
    if initial_path is not None:
        if not isinstance(initial_path, str) or "\0" in initial_path or len(initial_path) > 4096:
            raise RevealError("invalid_path", t("workspace.absolute_path", directory=directory))
        initial_path = initial_path.strip() or None
    title = t("workspace.picker_title", directory=directory)
    if sys.platform == "win32":
        selected = _pick_directory_windows(initial_path, title=title, directory=directory)
    elif sys.platform == "darwin":
        selected = _pick_directory_macos(initial_path, title=title, directory=directory)
    else:
        selected = _pick_directory_linux(initial_path, title=title, directory=directory)
    return {"path": selected, "cancelled": selected is None}


def reveal_windows(path, kind, *, directory=None):
    # Keep paths as Unicode Shell objects/strings. Explorer's command-line
    # parser also splits on commas in otherwise unquoted filenames.
    import pythoncom
    import pywintypes
    from win32com.client import Dispatch
    from win32com.shell import shell

    try:
        pythoncom.CoInitializeEx(pythoncom.COINIT_APARTMENTTHREADED)
        try:
            if kind == "file":
                item, _ = shell.SHILCreateFromPath(str(path), 0)
                # A full item ID with an empty selection opens its parent and selects it.
                shell.SHOpenFolderAndSelectItems(item, ())
            else:
                Dispatch("Shell.Application").Explore(str(path))
        finally:
            pythoncom.CoUninitialize()
    except (pywintypes.com_error, pywintypes.error, OSError) as exc:
        raise RevealError("unavailable", t("reveal.windows_explorer", directory=directory)) from exc


def show_target(data, *, directory=None):
    if not desktop_available():
        raise RevealError("unavailable", t("reveal.no_manager", directory=directory))
    path = Path(data["path"])
    kind = data["kind"]
    # Recheck the canonical path and kind after crossing the service boundary.
    try:
        mode = path.lstat().st_mode
        if path.resolve(strict=True) != path or not (stat.S_ISREG(mode) if kind == "file" else stat.S_ISDIR(mode)):
            raise RevealError("invalid_path", t("reveal.path_changed", directory=directory))
    except FileNotFoundError as exc:
        raise RevealError("not_found", t("reveal.file_moved", directory=directory)) from exc
    quiet = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if sys.platform == "win32":
        reveal_windows(path, kind, directory=directory)
    elif sys.platform == "darwin":
        opener = shutil.which("open")
        if not opener:
            raise RevealError("unavailable", t("reveal.no_manager", directory=directory))
        # Use `-R` for files and `-a Finder` for directories so .app bundles are never launched.
        cmd = [opener, "-R", str(path)] if kind == "file" else [opener, "-a", "Finder", str(path)]
        try:
            reply = subprocess.run(cmd, timeout=5, **quiet)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise RevealError("unavailable", t("reveal.manager_no_response", directory=directory)) from exc
        if reply.returncode != 0:
            raise RevealError("unavailable", t("reveal.manager_no_response", directory=directory))
    else:
        delivered = False
        if bus := shutil.which("gdbus"):
            method = "ShowItems" if kind == "file" else "ShowFolders"
            try:
                # Wait only for D-Bus dispatch acknowledgement, never for the window to close.
                reply = subprocess.run([bus, "call", "--session", "--timeout", "1", "--dest",
                    "org.freedesktop.FileManager1", "--object-path", "/org/freedesktop/FileManager1",
                    "--method", "org.freedesktop.FileManager1." + method, "['" + path.as_uri() + "']", ""],
                    timeout=1.5, **quiet)
                delivered = reply.returncode == 0
            except (OSError, subprocess.TimeoutExpired):
                pass
        if not delivered:
            opener = shutil.which("xdg-open")
            if not opener:
                raise RevealError("unavailable", t("reveal.manager_no_response", directory=directory))
            folder = path.parent if kind == "file" else path
            subprocess.Popen([opener, str(folder) + "/."], start_new_session=True, **quiet)
    return dict(data, revealed=True)
