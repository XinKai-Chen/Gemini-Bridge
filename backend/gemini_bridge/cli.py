"""Owner command line for local project registration and service startup."""
import argparse
import contextlib
import csv
import functools
import io
import json
import os
import re
import secrets
import queue
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

from . import __version__
from .i18n import t
from .reply_cli import add_reply_arguments, submit_reply
from .settings import port_number, read_json, state_dir, state_lock, validate_origin, write_json

EMPTY = {"default": None, "projects": {}}
NAME = re.compile(r"[a-zA-Z0-9_-]{1,64}")
TUNNEL_URL = re.compile(
    rb"https://(?!api\.trycloudflare\.com\b)[a-z0-9-]+\.trycloudflare\.com(?![/:a-zA-Z0-9._-])"
)


def config(directory):
    return read_json(directory / "projects.json", {"default": None, "projects": {}})


def init(directory):
    path = directory / "projects.json"
    if not path.exists():
        write_json(path, EMPTY)
    print(directory)


def registered_tasks(path):
    entries = json.loads(path.read_text(encoding="utf-8")) if path else {}
    if not isinstance(entries, dict):
        raise ValueError("The task file must contain an object keyed by task name.")
    for name, task in entries.items():
        if not NAME.fullmatch(name) or not isinstance(task, dict) or set(task) - {"argv", "timeout", "artifacts"}:
            raise ValueError(f"Invalid task configuration for {name!r}.")
        argv = task.get("argv")
        if not isinstance(argv, list) or not argv or any(not isinstance(arg, str) or "\0" in arg for arg in argv):
            raise ValueError(f"{name!r} requires a non-empty argv string array.")
        timeout = task.setdefault("timeout", 120)
        artifact_name = task.setdefault("artifacts", "outputs/{tag}")
        if not isinstance(artifact_name, str):
            raise ValueError(f"{name!r} requires a project-relative artifact path.")
        artifacts = Path(artifact_name)
        if type(timeout) is not int or not 1 <= timeout <= 3600 or artifacts.is_absolute() or ".." in artifacts.parts:
            raise ValueError(f"{name!r} requires a 1–3600 second timeout and a project-relative artifact path.")
    return entries


def edit_projects(directory, args):
    from .files import allow_new_unc, build_path_guard
    from .ssh_transport import is_ssh_spec, ssh_uri, ssh_workspace_name, validate_ssh_config
    from .workspace_admin import registered_workspace, revoke_workspace_access, workspace_name, workspace_root

    registry = config(directory)
    projects = registry["projects"]
    if args.command == "add":
        guard, protected = build_path_guard(None if os.name == "nt" else Path("/"), directory)
        if os.name == "nt":
            from .platform_files import validate_windows_path
            validate_windows_path(args.path)
        token = allow_new_unc.set(True)
        try:
            root = workspace_root(str(args.path.expanduser().absolute()), guard, protected, directory=directory)
            existing = registered_workspace(root, projects, guard, directory=directory, replacing=args.name)
        finally:
            allow_new_unc.reset(token)
        name = args.name or workspace_name(root) or "project"
        if not NAME.fullmatch(name):
            raise ValueError(t("workspace.id_format", directory=directory))
        if name in projects and not args.replace:
            raise ValueError(t("desktop.workspace_already_registered", directory=directory, name=name))
        reset_access = name not in projects
        if existing and existing != name:
            raise ValueError(t("desktop.workspace_already_registered", directory=directory, name=existing))
        projects[name] = {
            "root": str(root), "instructions": [], "tasks": registered_tasks(args.tasks_file),
        }
        if args.default or registry["default"] is None:
            registry["default"] = name
    elif args.command == "add-ssh":
        cfg = validate_ssh_config(
            args.host,
            args.remote_path,
            user=getattr(args, "user", None),
            port=getattr(args, "port", None),
            python_bin=getattr(args, "python", None) or "python3",
        )
        uri = ssh_uri(cfg)
        name = args.name or ssh_workspace_name(cfg["host"], cfg["remote_root"])
        if not NAME.fullmatch(name):
            raise ValueError(t("workspace.id_format", directory=directory))
        if name in projects and not args.replace:
            raise ValueError(t("desktop.workspace_already_registered", directory=directory, name=name))
        existing = next(
            (proj for proj, spec in projects.items() if proj != name and is_ssh_spec(spec) and spec.get("root") == uri),
            None,
        )
        if existing:
            raise ValueError(t("desktop.workspace_already_registered", directory=directory, name=existing))
        reset_access = name not in projects
        projects[name] = {
            "kind": "ssh",
            "root": uri,
            "ssh": cfg,
            "instructions": [],
            "tasks": {},
        }
        if args.default or registry["default"] is None:
            registry["default"] = name
    else:
        name = args.name
        if name not in projects:
            raise ValueError(t("workspace.not_found", directory=directory, project_id=name))
        reset_access = True
        del projects[name]
        if registry["default"] == name:
            registry["default"] = next(iter(projects), None)
    # Removed IDs, including ones left behind by older versions, must start fresh.
    control_path = directory / "control.sqlite3"
    if reset_access and control_path.is_file():
        from .control_store import Store
        try:
            store = Store(control_path)
            with store.tx() as db:
                revoke_workspace_access(store, db, name)
        except sqlite3.Error as exc:
            raise ValueError(t("desktop.workspace_revoke_failed", directory=directory, name=name, detail=exc)) from exc
    write_json(directory / "projects.json", registry)
    return name


def _find_cloudflared():
    found = shutil.which("cloudflared")
    if found:
        return found
    if os.name == "nt":
        candidates = [
            Path(sys.executable).resolve().parents[1] / "bin" / "cloudflared.exe",
            Path(os.environ.get("LOCALAPPDATA", "")) / "GeminiBridge" / "install" / "bin" / "cloudflared.exe",
        ]
        # GUI launchers can inherit PATH from before the Windows installer ran.
        for key in ("ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"):
            folder = os.environ.get(key)
            if folder:
                candidates.append(Path(folder) / "cloudflared" / "cloudflared.exe")
        for candidate in candidates:
            if candidate.is_file():
                return str(candidate)
    else:
        candidates = []
        env_bin = (os.environ.get("GEMINI_BRIDGE_BIN_DIR") or "").strip()
        if env_bin:
            candidates.append(Path(env_bin).expanduser() / "cloudflared")
        candidates.append(Path.home() / ".local" / "bin" / "cloudflared")
        for candidate in candidates:
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
    return None


def _check_tunnel_provider(explicit=None):
    # Keep existing Cloudflare launch scripts working, including --tunnel-provider auto.
    value = explicit or os.environ.get("GEMINI_BRIDGE_TUNNEL_PROVIDER") or "auto"
    if value.strip().casefold() not in ("auto", "cloudflare", "cf"):
        raise ValueError("Only Cloudflare supports Quick Tunnel. Select cloudflare or tailscale as the provider.")


_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0


def quick_tunnel_protocol_args():
    """Transport flags for Cloudflare tunnels (Quick and Named), defaulting to TCP/http2.

    cloudflared defaults to QUIC (UDP). Behind a TUN-mode proxy or a firewall that
    drops UDP to the Cloudflare edge, both Quick and Named tunnels can log
    "failed to dial to edge with quic: timeout: no recent network activity" and
    fail to connect or drop minutes after connecting. TCP/443 (http2) survives
    those networks, so it is the default here. Set
    GEMINI_BRIDGE_TUNNEL_PROTOCOL=quic to opt back into QUIC, or =auto to let
    cloudflared decide.
    """
    protocol = (os.environ.get("GEMINI_BRIDGE_TUNNEL_PROTOCOL") or "http2").strip().casefold()
    if protocol in ("http2", "quic"):
        return ["--protocol", protocol]
    return []


def _attach_windows_kill_on_close_job(proc):
    """在 Windows 上将 cloudflared 子进程绑定到 KILL_ON_JOB_CLOSE 作业对象，防止父进程异常退出后残留孤儿隧道。"""
    if os.name != "nt":
        return None
    pid = getattr(proc, "pid", None)
    if not isinstance(pid, int) or pid <= 0:
        return None
    try:
        import win32api
        import win32con
        import win32job
        from .windows_jobs import create_kill_on_close_job

        job = create_kill_on_close_job("")
        handle = None
        try:
            handle = win32api.OpenProcess(
                win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE,
                False,
                pid,
            )
            win32job.AssignProcessToJobObject(job, handle)
            proc._gb_windows_job = job
            return job
        except Exception:
            try:
                job.Close()
            except Exception:
                pass
            return None
        finally:
            if handle is not None:
                try:
                    handle.Close()
                except Exception:
                    pass
    except Exception:
        return None


@functools.lru_cache(maxsize=1)
def _win32_kernel32():
    import ctypes
    from ctypes import wintypes

    dll = ctypes.WinDLL("kernel32", use_last_error=True)
    dll.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    dll.OpenProcess.restype = wintypes.HANDLE
    dll.QueryFullProcessImageNameW.argtypes = (
        wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD),
    )
    dll.QueryFullProcessImageNameW.restype = wintypes.BOOL
    dll.GetProcessTimes.argtypes = (
        wintypes.HANDLE,
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
        ctypes.POINTER(wintypes.FILETIME),
    )
    dll.GetProcessTimes.restype = wintypes.BOOL
    dll.TerminateProcess.argtypes = (wintypes.HANDLE, wintypes.UINT)
    dll.TerminateProcess.restype = wintypes.BOOL
    dll.WaitForSingleObject.argtypes = (wintypes.HANDLE, wintypes.DWORD)
    dll.WaitForSingleObject.restype = wintypes.DWORD
    dll.CloseHandle.argtypes = (wintypes.HANDLE,)
    dll.CloseHandle.restype = wintypes.BOOL
    return dll


def _win32_process_start_token_from_handle(handle):
    import ctypes
    from ctypes import wintypes

    kernel32 = _win32_kernel32()
    creation = wintypes.FILETIME()
    exit_t = wintypes.FILETIME()
    kernel_t = wintypes.FILETIME()
    user_t = wintypes.FILETIME()
    if not kernel32.GetProcessTimes(
        handle, ctypes.byref(creation), ctypes.byref(exit_t), ctypes.byref(kernel_t), ctypes.byref(user_t)
    ):
        return None
    ticks = (creation.dwHighDateTime << 32) | creation.dwLowDateTime
    return str(ticks) if ticks > 0 else None


def _process_start_token(pid):
    if not isinstance(pid, int) or pid <= 0:
        return None
    if os.name == "nt":
        try:
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            kernel32 = _win32_kernel32()
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return None
            try:
                return _win32_process_start_token_from_handle(handle)
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return None
    if sys.platform.startswith("linux"):
        try:
            stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
            rparen = stat_text.rfind(")")
            if rparen == -1:
                return None
            fields = stat_text[rparen + 2:].split()
            return fields[19] if len(fields) > 19 else None
        except OSError:
            return None
    try:
        out = subprocess.run(["ps", "-p", str(pid), "-o", "lstart="], capture_output=True, text=True, timeout=2)
        if out.returncode != 0:
            return None
        token = " ".join(out.stdout.strip().split())
        return token or None
    except Exception:
        return None


def _is_managed_tunnel_pid(pid, expected_process="cloudflared", *, expected_started_at=None):
    """校验指定 PID 仍存活且确为预期的托管隧道进程（cloudflared），防止 PID 复用误杀无关进程。"""
    if not isinstance(pid, int) or pid <= 0 or pid == os.getpid():
        return False
    expected = (expected_process or "cloudflared").strip().casefold()
    if expected != "cloudflared":
        return False
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes

            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            kernel32 = _win32_kernel32()
            handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return False
            try:
                buf_len = wintypes.DWORD(1024)
                buf = ctypes.create_unicode_buffer(buf_len.value)
                if not kernel32.QueryFullProcessImageNameW(handle, 0, buf, ctypes.byref(buf_len)):
                    return False
                if Path(buf.value).name.casefold() != f"{expected}.exe":
                    return False
                if expected_started_at is not None:
                    actual_started = _win32_process_start_token_from_handle(handle)
                    if not actual_started or actual_started != str(expected_started_at):
                        return False
                return True
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    if sys.platform.startswith("linux"):
        try:
            comm = Path(f"/proc/{pid}/comm").read_text(encoding="utf-8", errors="replace").strip()
            if comm.casefold() != expected:
                return False
        except OSError:
            return False
    else:
        try:
            out = subprocess.run(
                ["ps", "-p", str(pid), "-o", "comm="],
                capture_output=True,
                text=True,
                timeout=2,
            )
            if out.returncode != 0:
                return False
            if Path(out.stdout.strip()).name.casefold() != expected:
                return False
        except Exception:
            return False
    if expected_started_at is not None:
        actual_started = _process_start_token(pid)
        if not actual_started or actual_started != str(expected_started_at):
            return False
    return True


def _is_cloudflared_pid(pid):
    """校验指定 PID 仍存活且确为 cloudflared 进程，防止 PID 复用误杀无关进程。"""
    return _is_managed_tunnel_pid(pid, "cloudflared")


def _terminate_pid(pid, expected_process="cloudflared", *, expected_started_at=None):
    """安全终止已确认的旧版托管隧道进程。"""
    if not _is_managed_tunnel_pid(pid, expected_process, expected_started_at=expected_started_at):
        return False
    if os.name == "nt":
        try:
            PROCESS_TERMINATE = 0x0001
            SYNCHRONIZE = 0x00100000
            kernel32 = _win32_kernel32()
            handle = kernel32.OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, False, pid)
            if not handle:
                return False
            try:
                if kernel32.TerminateProcess(handle, 1):
                    kernel32.WaitForSingleObject(handle, 2000)
                    return True
                return False
            finally:
                kernel32.CloseHandle(handle)
        except Exception:
            return False
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    deadline = time.monotonic() + 1.5
    while time.monotonic() < deadline:
        if not _is_managed_tunnel_pid(pid, expected_process, expected_started_at=expected_started_at):
            return True
        time.sleep(0.05)
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass
    return True


def _tunnel_meta_path(directory):
    if directory is None:
        return None
    return Path(directory) / "tunnel.json"


def _cleanup_stale_managed_tunnel(directory):
    """清理上一次未正常退出遗留的托管隧道进程。"""
    meta_path = _tunnel_meta_path(directory)
    if meta_path is None or not meta_path.is_file():
        return False
    cleaned = False
    try:
        meta = read_json(meta_path, {})
        pid = meta.get("pid") if isinstance(meta, dict) else None
        process_name = meta.get("process", "cloudflared") if isinstance(meta, dict) else "cloudflared"
        start_token = meta.get("processStartToken") if isinstance(meta, dict) else None
        if isinstance(pid, int) and pid > 0:
            if process_name == "cloudflared" and start_token is None:
                cleaned = _terminate_pid(pid)
            elif start_token is None:
                cleaned = _terminate_pid(pid, process_name)
            else:
                cleaned = _terminate_pid(pid, process_name, expected_started_at=start_token)
    except Exception:
        cleaned = False
    finally:
        try:
            meta_path.unlink(missing_ok=True)
        except OSError:
            pass
    return cleaned


def _record_managed_tunnel(directory, proc, kind):
    meta_path = _tunnel_meta_path(directory)
    pid = getattr(proc, "pid", None)
    if meta_path is None or not isinstance(pid, int) or pid <= 0:
        return
    try:
        if meta_path.parent.is_dir():
            payload = {"pid": pid, "kind": kind, "process": "cloudflared", "createdAt": int(time.time())}
            start_token = _process_start_token(pid)
            if start_token:
                payload["processStartToken"] = start_token
            write_json(meta_path, payload)
            proc._gb_tunnel_meta_path = meta_path
    except OSError:
        pass


def _clear_managed_tunnel(proc):
    meta_path = getattr(proc, "_gb_tunnel_meta_path", None)
    if meta_path is None:
        return
    proc._gb_tunnel_meta_path = None
    try:
        if not meta_path.is_file():
            return
        meta = read_json(meta_path, {})
        pid = getattr(proc, "pid", None)
        if not isinstance(meta, dict) or meta.get("pid") == pid:
            meta_path.unlink(missing_ok=True)
    except Exception:
        pass


def _find_external_cloudflared_pids(exclude_pids=()):
    """检测系统中是否已有其他 cloudflared 进程在运行（例如旧版孤儿进程或误装的系统服务）。"""
    excluded = set(exclude_pids)
    pids = []
    try:
        if os.name == "nt":
            out = subprocess.run(
                ["tasklist", "/FI", "IMAGENAME eq cloudflared.exe", "/FO", "CSV", "/NH"],
                capture_output=True,
                text=True,
                timeout=3,
                creationflags=_NO_WINDOW,
            )
            if out.returncode == 0 and out.stdout:
                for row in csv.reader(io.StringIO(out.stdout)):
                    if len(row) >= 2 and row[0].strip().casefold() == "cloudflared.exe":
                        raw_pid = row[1].strip()
                        if raw_pid.isdigit():
                            pid = int(raw_pid)
                            if pid not in excluded:
                                pids.append(pid)
        elif sys.platform.startswith("linux"):
            for entry in Path("/proc").iterdir():
                if not entry.name.isdigit():
                    continue
                pid = int(entry.name)
                if pid in excluded:
                    continue
                try:
                    comm = (entry / "comm").read_text(encoding="utf-8", errors="replace").strip()
                except OSError:
                    continue
                if comm.casefold() == "cloudflared":
                    pids.append(pid)
        else:
            out = subprocess.run(["pgrep", "-x", "cloudflared"], capture_output=True, text=True, timeout=2)
            if out.returncode == 0 and out.stdout:
                for line in out.stdout.splitlines():
                    raw_pid = line.strip()
                    if raw_pid.isdigit():
                        pid = int(raw_pid)
                        if pid not in excluded:
                            pids.append(pid)
    except Exception:
        return []
    return sorted(set(pids))


def stop_tunnel_process(proc):
    """优雅终止 cloudflared 子进程，并释放 Windows Job 句柄与 PID 记录。"""
    if proc is None:
        return
    try:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
    finally:
        job = getattr(proc, "_gb_windows_job", None)
        if job is not None:
            proc._gb_windows_job = None
            try:
                job.Close()
            except Exception:
                pass
        _clear_managed_tunnel(proc)


class QuickTunnelUnavailable(ValueError):
    """Transient Cloudflare provisioning error, safe to retry after a delay."""


class QuickTunnelLimited(QuickTunnelUnavailable):
    def __init__(self, message, output):
        super().__init__(message)
        self.retry_after = 0
        # cloudflared does not always include response headers in its logs.
        match = re.search(r'(?i)\bretry-after["\s:=]+(\d{1,10}\b|\w{3}, [^\r\n]{20} GMT)', output)
        if match:
            value = match[1]
            if value.isdigit():
                self.retry_after = int(value)
            else:
                from email.utils import parsedate_to_datetime
                with contextlib.suppress(ValueError, OverflowError, OSError):
                    self.retry_after = max(0, parsedate_to_datetime(value).timestamp() - time.time())


def start_quick_tunnel_process(port, *, stop_event=None, directory=None, provider=None):
    """Start a Cloudflare Quick Tunnel without switching providers on failure."""
    _check_tunnel_provider(provider)
    executable = _find_cloudflared()
    if executable is None:
        raise ValueError(t("desktop.missing_cloudflared", directory=directory))
    _cleanup_stale_managed_tunnel(directory)
    proc = subprocess.Popen(
        [executable, "tunnel", "--no-autoupdate", "--config", os.devnull,
         "--url", f"http://127.0.0.1:{port}", *quick_tunnel_protocol_args()],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        creationflags=_NO_WINDOW,
    )
    _attach_windows_kill_on_close_job(proc)
    _record_managed_tunnel(directory, proc, "quick")
    try:
        result = queue.Queue(maxsize=1)

        def drain():
            tail = b""
            reported = False
            while chunk := proc.stdout.read1(4096):
                if not reported:
                    tail = (tail + chunk)[-16384:]
                    match = TUNNEL_URL.search(tail)
                    if match:
                        result.put((match.group().decode(), None))
                        reported = True
            if not reported:
                result.put((None, tail.decode(errors="replace")))

        threading.Thread(target=drain, daemon=True).start()
        deadline = time.monotonic() + 45
        while True:
            if stop_event is not None and stop_event.is_set():
                raise InterruptedError(t("desktop.quick_tunnel_cancelled", directory=directory))
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise QuickTunnelUnavailable(t("desktop.quick_tunnel_timeout", directory=directory))
            try:
                url, error = result.get(timeout=min(remaining, 0.1) if stop_event is not None else remaining)
                break
            except queue.Empty:
                continue
        if error is not None:
            if "429" in error or "Too Many Requests" in error:
                raise QuickTunnelLimited(t("desktop.quick_tunnel_rate_limit", directory=directory), error)
            raise QuickTunnelUnavailable(t("desktop.quick_tunnel_no_url", directory=directory, detail=error[-500:].strip()))
        return url, proc
    except BaseException:
        stop_tunnel_process(proc)
        raise


def start_named_tunnel_process(token, origin, port, *, directory=None):
    """静默启动 Cloudflare Named Tunnel，返回 (validated_origin, proc)。"""
    cleaned_token = (token or "").strip()
    if not cleaned_token:
        raise ValueError(t("desktop.named_tunnel_missing_token", directory=directory))
    validated = validate_origin(origin, port)
    if not validated.startswith("https://"):
        raise ValueError(t("desktop.named_tunnel_missing_origin", directory=directory))
    executable = _find_cloudflared()
    if executable is None:
        raise ValueError(t("desktop.named_tunnel_missing_cloudflared", directory=directory))
    _cleanup_stale_managed_tunnel(directory)
    external_pids = _find_external_cloudflared_pids()
    warning = None
    if external_pids:
        warning = t(
            "desktop.named_tunnel_existing_cloudflared",
            directory=directory,
            pids=", ".join(str(p) for p in external_pids),
        )
        print(f"gemini-bridge: WARN: {warning}", file=sys.stderr, flush=True)
    env = os.environ.copy()
    env["TUNNEL_TOKEN"] = cleaned_token
    proc = subprocess.Popen(
        [executable, "tunnel", "--no-autoupdate", *quick_tunnel_protocol_args(), "run"],
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        creationflags=_NO_WINDOW,
    )
    _attach_windows_kill_on_close_job(proc)
    _record_managed_tunnel(directory, proc, "named")
    if warning:
        proc._gb_tunnel_warning = warning
    try:
        tail = bytearray()
        tail_lock = threading.Lock()

        def drain():
            while chunk := proc.stdout.read1(4096):
                with tail_lock:
                    tail.extend(chunk)
                    if len(tail) > 8192:
                        del tail[:-8192]

        drain_thread = threading.Thread(target=drain, daemon=True)
        drain_thread.start()
        deadline = threading.Event()
        for _ in range(15):
            if proc.poll() is not None:
                drain_thread.join(timeout=1.5)
                with tail_lock:
                    detail = tail[-500:].decode(errors="replace").strip()
                if not detail:
                    detail = t("desktop.named_tunnel_exit_code", directory=directory, code=proc.returncode)
                raise ValueError(t("desktop.named_tunnel_failed", directory=directory, detail=detail))
            deadline.wait(0.1)
        return validated, proc
    except BaseException:
        stop_tunnel_process(proc)
        raise


@contextlib.contextmanager
def quick_tunnel(port, *, directory=None, provider=None):
    url, proc = start_quick_tunnel_process(port, directory=directory, provider=provider)
    try:
        yield url, proc
    finally:
        stop_tunnel_process(proc)


@contextlib.contextmanager
def named_tunnel(token, origin, port, *, directory=None):
    """启动 Cloudflare Named Tunnel，配合固定 HTTPS 域名使用，避免重启换址。"""
    validated, proc = start_named_tunnel_process(token, origin, port, directory=directory)
    try:
        yield validated, proc
    finally:
        stop_tunnel_process(proc)


@contextlib.contextmanager
def relay_tunnel(relay_url, relay_token, port):
    """启动内置 WebSocket 固定中转隧道（Relay）。"""
    from .relay_client import start_relay_tunnel

    if not (relay_token or "").strip():
        raise ValueError("Relay token is required. Run `gemini-bridge relay-login` or pass --relay-token.")
    origin, proc = start_relay_tunnel(relay_url, relay_token, port)
    try:
        yield origin, proc
    finally:
        stop_tunnel_process(proc)


def build_connection_command(prefs):
    """根据已保存的连接偏好生成脱敏的 CLI 启动命令（不含任何明文密钥）。"""
    mode = prefs.get("mode") if prefs.get("mode") in ("tunnel", "serve") else "tunnel"
    provider = prefs.get("tunnelProvider") if prefs.get("tunnelProvider") in ("cloudflare", "tailscale", "relay") else "cloudflare"
    auth_mode = prefs.get("authMode") if prefs.get("authMode") in ("oauth", "secret-url") else "oauth"
    origin = str(prefs.get("origin") or "").strip()
    relay_url = str(prefs.get("relayUrl") or "").strip()
    port = prefs.get("port")
    parts = ["gemini-bridge", mode]
    if mode == "tunnel":
        if provider == "relay":
            parts.extend(["--tunnel-provider", "relay"])
            if relay_url and relay_url != "https://relay.gemini-bridge.bar":
                parts.extend(["--relay-url", relay_url])
        elif provider == "tailscale":
            parts.extend(["--tunnel-provider", "tailscale"])
        elif origin:
            parts.extend(["--origin", origin])
    elif origin:
        parts.extend(["--origin", origin])
    if port not in (None, "", 47645):
        parts.extend(["--port", str(port)])
    if auth_mode == "secret-url":
        parts.extend(["--auth", "secret-url"])
    return " ".join(parts)


def _resolve_tunnel_context(mode, args, port, *, directory=None):
    origin_arg = getattr(args, "origin", None) or os.environ.get("GEMINI_BRIDGE_ORIGIN")
    token_arg = getattr(args, "tunnel_token", None) or os.environ.get("GEMINI_BRIDGE_TUNNEL_TOKEN")
    provider_arg = getattr(args, "tunnel_provider", None) or os.environ.get("GEMINI_BRIDGE_TUNNEL_PROVIDER")
    relay_url_arg = getattr(args, "relay_url", None) or os.environ.get("GEMINI_BRIDGE_RELAY_URL")
    relay_token_arg = getattr(args, "relay_token", None) or os.environ.get("GEMINI_BRIDGE_RELAY_TOKEN")
    if mode == "tunnel":
        if provider_arg == "relay" or (relay_token_arg and provider_arg in (None, "relay")):
            from .desktop_ui import DEFAULT_DESKTOP_PREFS, load_desktop_prefs

            saved = load_desktop_prefs(directory) if directory is not None else DEFAULT_DESKTOP_PREFS
            url = relay_url_arg or saved.get("relayUrl") or DEFAULT_DESKTOP_PREFS["relayUrl"]
            token = relay_token_arg or saved.get("relayToken") or ""
            return relay_tunnel(url, token, port)
        if token_arg:
            return named_tunnel(token_arg, origin_arg, port, directory=directory)
        return quick_tunnel(port, directory=directory, provider=provider_arg)
    return contextlib.nullcontext((validate_origin(origin_arg, port), None))


def run(directory, args, *, mode=None, on_ready=None, stop_event=None, external_tunnel=None, origin_provider=None):
    from .owner_auth import ensure_secret_url_token
    from .service import server

    run_mode = mode or args.command
    auth_mode = getattr(args, "auth", None) or "oauth"
    if auth_mode not in ("oauth", "secret-url"):
        raise ValueError(f"Unsupported auth mode: {auth_mode!r}")
    port = port_number(args.port)
    with state_lock(directory), socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        if not (directory / "projects.json").exists():
            init(directory)
        option = socket.SO_EXCLUSIVEADDRUSE if os.name == "nt" else socket.SO_REUSEADDR
        listener.setsockopt(socket.SOL_SOCKET, option, 1)
        bind_deadline = time.monotonic() + 3.0
        explicit_port = args.port is not None or bool(os.environ.get("GEMINI_BRIDGE_PORT"))
        can_fallback = not explicit_port and external_tunnel is None
        while True:
            try:
                listener.bind(("127.0.0.1", port))
                break
            except OSError as exc:
                winerr = getattr(exc, "winerror", None)
                errno_val = getattr(exc, "errno", None)
                is_acces = winerr == 10013
                is_inuse = winerr == 10048 or errno_val == 98
                if not (is_acces or is_inuse):
                    raise
                if stop_event is not None and stop_event.is_set():
                    raise
                if is_acces or time.monotonic() >= bind_deadline:
                    if not can_fallback:
                        raise
                    listener.bind(("127.0.0.1", 0))
                    fallback_port = listener.getsockname()[1]
                    print(
                        f"Default port {port} unavailable ({exc}); falling back to 127.0.0.1:{fallback_port}",
                        file=sys.stderr,
                        flush=True,
                    )
                    port = fallback_port
                    break
                time.sleep(0.2)
        listener.listen(128)
        if origin_provider:
            external_tunnel = (origin_provider(port), None)
        tunnel = (
            contextlib.nullcontext(external_tunnel)
            if external_tunnel is not None
            else _resolve_tunnel_context(run_mode, args, port, directory=directory)
        )
        with tunnel as (origin, cloudflared):
            nonce = secrets.token_urlsafe(24)
            secret_token = ensure_secret_url_token(directory) if auth_mode == "secret-url" else None
            mcp_path = f"/mcp/{secret_token}" if secret_token else "/mcp"
            runtime = directory / "runtime.json"

            def publish(url):
                write_json(runtime, {
                    "port": port, "origin": url, "nonce": nonce, "pid": os.getpid(),
                    "authMode": auth_mode, "mcpPath": mcp_path,
                })
                if on_ready is not None:
                    on_ready(url, service, mcp_path, auth_mode)

            managed = {"on_origin": publish} if origin_provider else {}
            service = server(
                directory, port, origin, power=args.enable_power,
                plugins=[] if args.no_plugins else args.plugin, nonce=nonce,
                auth_mode=auth_mode, secret_token=secret_token,
                approval_wait=getattr(args, "approval_wait", None), **managed,
            )
            if not origin_provider:
                publish(origin)
            run_finished = threading.Event()
            if cloudflared:
                def watch():
                    while not run_finished.is_set():
                        if cloudflared.poll() is not None:
                            service.should_exit = True
                            return
                        run_finished.wait(0.2)

                threading.Thread(target=watch, daemon=True).start()
            if stop_event is not None:
                def watch_stop():
                    while not stop_event.wait(0.25):
                        if run_finished.is_set():
                            return
                    service.should_exit = True
                    if not run_finished.wait(timeout=2.0):
                        service.force_exit = True

                threading.Thread(target=watch_stop, daemon=True).start()
            try:
                if not origin_provider:
                    print(f"MCP endpoint: {origin}{mcp_path}", flush=True)
                service.run(sockets=[listener])
                if origin_provider and not stop_event.is_set():
                    raise RuntimeError("Local MCP server stopped unexpectedly")
            finally:
                run_finished.set()
                runtime.unlink(missing_ok=True)


def run_app(directory, args):
    """一体化托管模式：由桌面伴侣界面统一控制 serve/tunnel 启动、停止与授权模式。"""
    from .desktop_ui import ServiceController, SingleInstanceGuard, load_desktop_prefs, run_desktop_companion

    guard = SingleInstanceGuard(directory)
    if not guard.acquire():
        guard.signal_existing()
        return

    saved = load_desktop_prefs(directory)
    initial_config = {
        "mode": args.mode if args.mode is not None else saved["mode"],
        "authMode": args.auth if args.auth is not None else saved["authMode"],
        "origin": args.origin if args.origin is not None else saved["origin"],
        "tunnelToken": args.tunnel_token if args.tunnel_token is not None else saved["tunnelToken"],
        "port": args.port if args.port is not None else saved["port"],
        "noPlugins": bool(args.no_plugins),
        "plugins": list(args.plugin or []),
        "enablePower": bool(args.enable_power),
        "approvalWait": args.approval_wait,
        "tunnelProvider": args.tunnel_provider or os.environ.get("GEMINI_BRIDGE_TUNNEL_PROVIDER") or saved["tunnelProvider"],
        "relayUrl": getattr(args, "relay_url", None) or os.environ.get("GEMINI_BRIDGE_RELAY_URL") or saved["relayUrl"],
        "relayToken": getattr(args, "relay_token", None) or os.environ.get("GEMINI_BRIDGE_RELAY_TOKEN") or saved["relayToken"],
    }
    controller = ServiceController(directory, initial_config)
    if not args.no_autostart:
        controller.start(initial_config)
    try:
        run_desktop_companion(
            directory,
            controller=controller,
            use_tray=not args.no_tray,
            start_hidden=args.start_hidden,
            on_shutdown=controller.stop,
        )
    finally:
        controller.stop()
        guard.release()


def relay_login(directory, relay_url=None, *, timeout=300.0):
    """通过系统浏览器完成免费固定中转（Relay）登录并自动保存凭证到本机偏好。"""
    from .desktop_ui import DEFAULT_DESKTOP_PREFS, load_desktop_prefs, save_desktop_prefs
    from .relay_client import start_relay_browser_login

    saved = load_desktop_prefs(directory)
    target_url = (relay_url or saved.get("relayUrl") or DEFAULT_DESKTOP_PREFS["relayUrl"]).strip()
    done = threading.Event()
    result = {}

    def _on_credentials(base, token, origin, slug):
        current = load_desktop_prefs(directory)
        current.update({
            "mode": "tunnel",
            "tunnelProvider": "relay",
            "relayUrl": base,
            "relayToken": token,
        })
        save_desktop_prefs(directory, current)
        result["origin"] = origin
        result["slug"] = slug
        done.set()

    info = start_relay_browser_login(target_url, _on_credentials)
    print(f"Open in browser to sign in: {info['loginUrl']}", flush=True)
    if not done.wait(timeout=timeout):
        raise RuntimeError("Timed out waiting for relay browser sign-in.")
    print(f"Relay connected: {result.get('origin', '')}", flush=True)
    print("Run `gemini-bridge tunnel --tunnel-provider relay` or `gemini-bridge start` to connect.", flush=True)
    return result


def run_saved(directory, args):
    """按 desktop_prefs.json 中保存的连接选项直接启动服务（适合 Linux/macOS 与浏览器扩展联动）。"""
    from types import SimpleNamespace
    from .desktop_ui import ServiceController, load_desktop_prefs

    prefs = load_desktop_prefs(directory)
    mode = prefs["mode"]
    run_args = SimpleNamespace(
        command=mode,
        port=prefs["port"],
        origin=prefs["origin"] or None,
        tunnel_token=prefs["tunnelToken"] or None,
        tunnel_provider=prefs["tunnelProvider"],
        relay_url=prefs["relayUrl"] or None,
        relay_token=prefs["relayToken"] or None,
        auth=prefs["authMode"],
        no_plugins=bool(getattr(args, "no_plugins", False)),
        plugin=getattr(args, "plugin", None),
        enable_power=bool(getattr(args, "enable_power", False)),
        approval_wait=getattr(args, "approval_wait", None),
    )
    if mode == "tunnel":
        def announce(url, service, path, auth):
            if url:
                print(f"MCP endpoint: {url}{path}", flush=True)
            else:
                print("Local MCP running. Waiting for public tunnel.", flush=True)

        controller = ServiceController(directory)
        try:
            controller.run_managed(run_args, announce, threading.Event(), console=True)
        finally:
            controller.stop()
    else:
        run(directory, run_args, mode="serve")


def approve(directory, ticket):
    from .owner_auth import OwnerAuth

    runtime = read_json(directory / "runtime.json", {})
    if not runtime:
        raise ValueError("Start the service and open the connector approval page first.")
    auth = OwnerAuth(directory / "owner.sqlite3", runtime["origin"], "registered project permissions")
    if not auth.approve(ticket):
        raise ValueError("Invalid or expired owner approval code.")
    print("Approved. Return to the browser and select Continue.")


def terminate(_signal, _frame):
    # Uvicorn re-delivers handled signals after ASGI shutdown. Unwind the
    # outer lock, runtime metadata and tunnel cleanup on SIGTERM too.
    raise KeyboardInterrupt


def main(argv=None):
    parser = argparse.ArgumentParser(prog="gemini-bridge")
    parser.add_argument("--version", action="version", version=__version__)
    commands = parser.add_subparsers(dest="command", required=True)
    reply = commands.add_parser("reply", help="Send a local agent report to the dispatching chat")
    add_reply_arguments(reply)
    reply.add_argument("--state-dir", type=Path, help="State directory of the dispatching Bridge")
    commands.add_parser("init", help="Initialize local state")
    add = commands.add_parser("add", help="Register a trusted project directory")
    add.add_argument("path", type=Path)
    add.add_argument("--name")
    add.add_argument("--default", action="store_true")
    add.add_argument("--replace", action="store_true")
    add.add_argument("--tasks-file", type=Path)
    add_ssh = commands.add_parser("add-ssh", help="Register a remote SSH project directory (uses local ~/.ssh/config)")
    add_ssh.add_argument("host", help="SSH host, user@host, or ~/.ssh/config alias")
    add_ssh.add_argument("remote_path", help="Absolute POSIX directory path on the remote server")
    add_ssh.add_argument("--name", help="Project ID (defaults to remote directory name)")
    add_ssh.add_argument("--user", help="Optional SSH username override")
    add_ssh.add_argument("--port", type=int, help="Optional SSH port override")
    add_ssh.add_argument("--python", default="python3", help="Remote Python 3 executable (default: python3)")
    add_ssh.add_argument("--default", action="store_true", help="Set as the default workspace")
    add_ssh.add_argument("--replace", action="store_true", help="Replace an existing project with the same name")
    add_ssh.add_argument("--no-probe", action="store_true", help="Skip live SSH connectivity check when registering")
    test_ssh = commands.add_parser("test-ssh", help="Test SSH connectivity and remote worker environment")
    test_ssh.add_argument("target", help="Registered SSH project ID or SSH host/alias")
    test_ssh.add_argument("--remote-path", help="Optional remote directory path to verify")
    test_ssh.add_argument("--user", help="Optional SSH username override")
    test_ssh.add_argument("--port", type=int, help="Optional SSH port override")
    test_ssh.add_argument("--python", default="python3", help="Remote Python 3 executable (default: python3)")
    commands.add_parser("remove", help="Unregister a project").add_argument("name")
    commands.add_parser("projects", help="List registered projects")
    commands.add_parser("approve", help="Approve the OAuth link code shown in your browser").add_argument("code")
    relay_cmd = commands.add_parser("relay-login", help="Sign in to a fixed-URL Relay server and save credentials locally")
    relay_cmd.add_argument("--relay-url", help="Relay server base URL (defaults to saved preference or official relay)")
    start_cmd = commands.add_parser("start", help="Start MCP service using the saved connection preferences")
    start_selected = start_cmd.add_mutually_exclusive_group()
    start_selected.add_argument("--no-plugins", action="store_true")
    start_selected.add_argument("--plugin", action="append", help="Enable only the named installed plugins")
    start_cmd.add_argument("--enable-power", action="store_true", help="Enable the optional Linux logind tools")
    start_cmd.add_argument(
        "--approval-wait",
        type=float,
        default=None,
        help="Seconds to wait for quick local approval before returning pending (0-45; env GEMINI_BRIDGE_APPROVAL_WAIT_SECONDS)",
    )
    install = commands.add_parser("install-host", help="Register the user-level browser native host")
    install.add_argument("--chrome-id", action="append", default=[], help="Chromium extension ID; repeat for multiple IDs")
    desktop = commands.add_parser("desktop", help="Launch the standalone desktop approval companion")
    desktop.add_argument("--no-tray", action="store_true", help="Open the console directly without background controls")
    desktop.add_argument("--start-hidden", action="store_true", help="Start in the background (default on Windows)")
    for name in ("serve", "tunnel", "app"):
        help_text = {
            "serve": "Serve MCP locally",
            "tunnel": "Serve MCP with Cloudflare or Tailscale Funnel",
            "app": "Start MCP service, HTTPS tunnel, and standalone desktop companion together",
        }[name]
        serve = commands.add_parser(name, help=help_text)
        serve.add_argument("--port", type=int)
        selected = serve.add_mutually_exclusive_group()
        selected.add_argument("--no-plugins", action="store_true")
        selected.add_argument("--plugin", action="append", help="Enable only the named installed plugins")
        serve.add_argument("--enable-power", action="store_true", help="Enable the optional Linux logind tools")
        serve.add_argument("--origin", help="Public HTTPS origin for reverse proxy or Cloudflare Named Tunnel")
        serve.add_argument(
            "--auth",
            choices=("oauth", "secret-url"),
            default=None if name == "app" else "oauth",
            help="Authentication mode: standard OAuth 2.1 or 256-bit secret-url for direct desktop client linking",
        )
        serve.add_argument(
            "--approval-wait",
            type=float,
            default=None,
            help="Seconds to wait for quick local approval before returning pending (0-45; env GEMINI_BRIDGE_APPROVAL_WAIT_SECONDS)",
        )
        if name in ("tunnel", "app"):
            serve.add_argument("--tunnel-token", help="Cloudflare Named Tunnel token for a fixed HTTPS domain")
            serve.add_argument(
                "--tunnel-provider",
                choices=("auto", "cloudflare", "tailscale", "relay"),
                default=None,
                help="Use Cloudflare (default), built-in fixed-URL Relay, or Tailscale Funnel",
            )
            serve.add_argument("--relay-url", help="Fixed-URL Relay server base URL (e.g. https://relay.gemini-bridge.bar)")
            serve.add_argument("--relay-token", help="Fixed-URL Relay bearer token (gbr_...)")
        if name == "app":
            serve.add_argument("--mode", choices=("tunnel", "serve"), default=None,
                               help="Run with a tunnel or local/reverse-proxy serve mode (defaults to saved preference)")
            serve.add_argument("--no-autostart", action="store_true",
                               help="Open the desktop companion without auto-starting the MCP service")
            serve.add_argument("--no-tray", action="store_true", help="Open the console directly without background controls")
            serve.add_argument("--start-hidden", action="store_true", help="Start in the background (default on Windows)")
    argv = list(sys.argv[1:] if argv is None else argv)
    # Older installations issued 32-character base64url codes, including leading hyphens.
    if len(argv) == 2 and argv[0] == "approve" and re.fullmatch(r"-[A-Za-z0-9_-]{31}", argv[1]):
        argv.insert(1, "--")
    args = parser.parse_args(argv)
    directory = state_dir()
    os.umask(0o077)
    try:
        if args.command == "reply":
            from .control_store import Store
            from .native_host import health

            directory = args.state_dir or directory
            instance, _ = health(directory)
            path = directory / "control.sqlite3"
            if not instance or not path.is_file():
                raise ValueError("Cannot reach the local Bridge mailbox in this state directory.")
            receipt = submit_reply(Store(path, note_instance=instance), args)
            print(json.dumps(receipt, ensure_ascii=False))
        elif args.command == "projects":
            print(json.dumps(config(directory), indent=2, ensure_ascii=False))
        elif args.command == "test-ssh":
            from .ssh_transport import SshManager, is_ssh_spec, validate_ssh_config

            registry = config(directory)
            spec = registry.get("projects", {}).get(args.target)
            if is_ssh_spec(spec) and not args.remote_path:
                cfg = dict(spec["ssh"])
            else:
                cfg = validate_ssh_config(
                    args.target,
                    args.remote_path or "/",
                    user=args.user,
                    port=args.port,
                    python_bin=args.python,
                )
            mgr = SshManager()
            try:
                if args.remote_path or is_ssh_spec(spec):
                    info = mgr.probe(cfg)
                else:
                    info = mgr.connection(cfg).call("ping", {}, timeout=20.0, retry_on_disconnect=True)
            finally:
                mgr.close_all()
            print(json.dumps({"host": cfg["host"], **info}, indent=2, ensure_ascii=False))
        elif args.command == "add-ssh":
            from .ssh_transport import SshManager, validate_ssh_config

            cfg = validate_ssh_config(
                args.host,
                args.remote_path,
                user=args.user,
                port=args.port,
                python_bin=args.python,
            )
            if not args.no_probe:
                mgr = SshManager()
                try:
                    mgr.probe(cfg)
                finally:
                    mgr.close_all()
            # Try hot-adding to a running service first so no restart is required.
            hot_added = None
            from .control_store import Store
            from .native_host import health
            from .workspace_admin import WorkspaceError, native_workspace_request

            instance, _ = health(directory)
            control_path = directory / "control.sqlite3"
            if instance and control_path.is_file():
                try:
                    catalog = Store(control_path, note_instance=instance).catalog(instance)
                    reply = native_workspace_request(
                        catalog,
                        {
                            "op": "projects.addSsh",
                            "host": cfg["host"],
                            "remoteRoot": cfg["remote_root"],
                            "user": cfg["user"],
                            "port": cfg["port"],
                            "python": cfg["python"],
                            "name": args.name or "",
                            "makeDefault": bool(args.default),
                            "replace": bool(args.replace),
                        },
                        directory=directory,
                    )
                    hot_added = reply["id"]
                except WorkspaceError as exc:
                    if exc.code != "unavailable":
                        raise ValueError(str(exc)) from exc
            if hot_added is not None:
                print(hot_added)
            else:
                with state_lock(directory):
                    print(edit_projects(directory, args))
        elif args.command == "approve":
            approve(directory, args.code)
        elif args.command == "relay-login":
            relay_login(directory, getattr(args, "relay_url", None))
        elif args.command == "start":
            prior = signal.signal(signal.SIGTERM, terminate)
            try:
                run_saved(directory, args)
            finally:
                signal.signal(signal.SIGTERM, prior)
        elif args.command == "install-host":
            from .install_host import install as register

            register(directory, args.chrome_id)
        elif args.command == "desktop":
            if sys.platform == "win32" and os.environ.get("GEMINI_BRIDGE_HEADLESS") != "1":
                args.mode = None
                args.auth = None
                args.origin = None
                args.tunnel_token = None
                args.port = None
                args.no_plugins = False
                args.plugin = None
                args.enable_power = False
                args.approval_wait = None
                args.tunnel_provider = None
                args.no_autostart = False
                prior = signal.signal(signal.SIGTERM, terminate)
                try:
                    run_app(directory, args)
                finally:
                    signal.signal(signal.SIGTERM, prior)
            else:
                from .desktop_ui import run_desktop_companion

                run_desktop_companion(
                    directory,
                    use_tray=not args.no_tray,
                    start_hidden=args.start_hidden,
                )
        elif args.command == "app":
            prior = signal.signal(signal.SIGTERM, terminate)
            try:
                run_app(directory, args)
            finally:
                signal.signal(signal.SIGTERM, prior)
        elif args.command in ("serve", "tunnel"):
            prior = signal.signal(signal.SIGTERM, terminate)
            try:
                if args.command == "tunnel" and sys.platform == "win32" and os.environ.get("GEMINI_BRIDGE_HEADLESS") != "1":
                    args.mode = "tunnel"
                    args.no_autostart = False
                    args.no_tray = False
                    args.start_hidden = False
                    run_app(directory, args)
                elif args.command == "tunnel":
                    from .desktop_ui import ServiceController

                    def announce(url, service, path, auth):
                        if url:
                            print(f"MCP endpoint: {url}{path}", flush=True)
                        else:
                            print("Local MCP running. Waiting for public tunnel.", flush=True)

                    controller = ServiceController(directory)
                    try:
                        controller.run_managed(args, announce, threading.Event(), console=True)
                    finally:
                        controller.stop()
                else:
                    run(directory, args)
            finally:
                signal.signal(signal.SIGTERM, prior)
        else:
            with state_lock(directory):
                if args.command == "init":
                    init(directory)
                else:
                    print(edit_projects(directory, args))
    except (ValueError, OSError, RuntimeError) as exc:
        parser.exit(1, f"gemini-bridge: {exc}\n")
    except KeyboardInterrupt:
        parser.exit(130)


if __name__ == "__main__":
    main()
