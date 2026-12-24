"""Owner-only Native Messaging v1 control plane."""

import http.client
import json
import os
import signal
import sqlite3
import struct
import subprocess
import sys
import time
from urllib.parse import urlsplit

from . import __version__
from .control_store import Problem, Store
from .i18n import save_ui_lang_pref, t, ui_language_payload
from .settings import (
    drive_roots_allowed, drive_roots_override, is_drive_root, read_json, set_drive_roots_allowed, state_dir,
    stored_drive_roots_allowed, state_lock, write_json,
)

from .workspace_admin import WorkspaceError, native_add, native_add_ssh, native_remove, native_workspace_request
from .path_reveal import RevealError, desktop_available, pick_directory, picker_available, show_target

MAX_REQUEST = 8192
MAX_REPLY = 1024 * 1024 - 1


def health(directory):
    runtime = read_json(directory / "runtime.json", {})
    if not runtime:
        return None, {}
    connection = http.client.HTTPConnection("127.0.0.1", runtime["port"], timeout=1.25)
    try:
        connection.request("GET", "/healthz", headers={"X-Gemini-Bridge-Check": runtime["nonce"]})
        reply = connection.getresponse()
        if (reply.status == 200 and reply.read(16) == b"ready\n"
            and reply.getheader("X-Gemini-Bridge-Enforcement") == "v1"
            and reply.getheader("X-Gemini-Bridge-Catalog") == runtime["origin"]):
            return runtime["origin"], {"port": runtime["port"], "version": __version__,
                                       "origin": runtime["origin"]}
    except (OSError, http.client.HTTPException):
        pass
    finally:
        connection.close()
    return None, {}


def _public_connection_prefs(directory):
    """返回脱敏后的连接偏好（绝不向扩展或网页暴露 tunnelToken / relayToken 明文）。"""
    from .cli import build_connection_command
    from .desktop_ui import load_desktop_prefs

    prefs = load_desktop_prefs(directory)
    return {
        "mode": prefs["mode"],
        "tunnelProvider": prefs["tunnelProvider"],
        "origin": prefs["origin"],
        "port": prefs["port"],
        "authMode": prefs["authMode"],
        "relayUrl": prefs["relayUrl"],
        "hasTunnelToken": bool(prefs["tunnelToken"]),
        "hasRelayToken": bool(prefs["relayToken"]),
        "cliCommand": build_connection_command(prefs),
    }


def _validate_http_url(raw, *, allow_empty=True, allow_loopback_http=False):
    text = str(raw or "").strip()
    if not text:
        if allow_empty:
            return ""
        raise Problem("invalid_request", "URL is required.")
    parsed = urlsplit(text)
    if parsed.scheme == "https" and parsed.netloc:
        return text.rstrip("/")
    if allow_loopback_http and parsed.scheme == "http" and parsed.hostname in ("127.0.0.1", "localhost"):
        return text.rstrip("/")
    raise Problem("invalid_request", "Please enter a valid https:// URL.")


def _save_connection_prefs(directory, request):
    from .desktop_ui import DEFAULT_DESKTOP_PREFS, load_desktop_prefs, save_desktop_prefs

    current = load_desktop_prefs(directory)
    mode = request.get("mode", current["mode"])
    if mode not in ("tunnel", "serve"):
        raise Problem("invalid_request", t("native.invalid_fields", directory=directory))
    provider = request.get("tunnelProvider", current["tunnelProvider"])
    if provider not in ("cloudflare", "tailscale", "relay"):
        raise Problem("invalid_request", t("native.invalid_fields", directory=directory))
    auth_mode = request.get("authMode", current["authMode"])
    if auth_mode not in ("oauth", "secret-url"):
        raise Problem("invalid_request", t("native.invalid_fields", directory=directory))
    origin = _validate_http_url(
        request.get("origin", current["origin"]),
        allow_empty=True,
        allow_loopback_http=(mode == "serve"),
    )
    relay_url_raw = request.get("relayUrl", current["relayUrl"]) or DEFAULT_DESKTOP_PREFS["relayUrl"]
    relay_url = _validate_http_url(relay_url_raw, allow_empty=False, allow_loopback_http=True)
    port_raw = request.get("port", current["port"])
    if port_raw in (None, ""):
        port = None
    elif type(port_raw) is int and 1024 <= port_raw <= 65535:
        port = port_raw
    elif isinstance(port_raw, str) and port_raw.strip().isdigit() and 1024 <= int(port_raw.strip()) <= 65535:
        port = int(port_raw.strip())
    else:
        raise Problem("invalid_request", t("native.invalid_fields", directory=directory))

    tunnel_token = current["tunnelToken"]
    if request.get("clearTunnelToken") is True:
        tunnel_token = ""
    elif isinstance(request.get("tunnelToken"), str) and request["tunnelToken"].strip():
        tunnel_token = request["tunnelToken"].strip()

    relay_token = current["relayToken"]
    if request.get("clearRelayToken") is True:
        relay_token = ""
    elif isinstance(request.get("relayToken"), str) and request["relayToken"].strip():
        relay_token = request["relayToken"].strip()

    save_desktop_prefs(directory, {
        "mode": mode,
        "tunnelProvider": provider,
        "origin": origin,
        "port": port,
        "authMode": auth_mode,
        "relayUrl": relay_url,
        "tunnelToken": tunnel_token,
        "relayToken": relay_token,
    })
    return _public_connection_prefs(directory)


def _start_relay_login_process(directory, relay_url=""):
    from pathlib import Path
    from .desktop_ui import DEFAULT_DESKTOP_PREFS, load_desktop_prefs

    saved = load_desktop_prefs(directory)
    target = _validate_http_url(
        relay_url or saved.get("relayUrl") or DEFAULT_DESKTOP_PREFS["relayUrl"],
        allow_empty=False,
        allow_loopback_http=True,
    )
    exe = Path(sys.executable)
    if sys.platform == "win32" and exe.name.lower() == "python.exe":
        pythonw = exe.with_name("pythonw.exe")
        if pythonw.is_file():
            exe = pythonw
    cmd = [str(exe), "-m", "gemini_bridge", "relay-login", "--relay-url", target]
    env = os.environ.copy()
    if directory is not None:
        env["GEMINI_BRIDGE_STATE_DIR"] = str(directory)
    kwargs = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
        "env": env,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
    else:
        kwargs["start_new_session"] = True
    try:
        subprocess.Popen(cmd, **kwargs)
    except OSError as exc:
        raise Problem("unavailable", str(exc)) from exc
    return {"started": True, "relayUrl": target}


def _pid_is_gemini_bridge(pid):
    if type(pid) is not int or pid <= 1:
        return False
    if sys.platform.startswith("linux"):
        try:
            cmdline = open(f"/proc/{pid}/cmdline", "rb").read().decode("utf-8", errors="ignore")
            return "gemini_bridge" in cmdline or "gemini-bridge" in cmdline
        except OSError:
            return False
    return True


def _apply_connection_prefs(directory):
    """在非桌面伴侣环境下按已保存的连接选项重启/拉起本地服务。"""
    runtime = read_json(directory / "runtime.json", {})
    old_pid = runtime.get("pid") if isinstance(runtime, dict) else None
    stopped_old = False
    if _pid_is_gemini_bridge(old_pid) and sys.platform != "win32":
        try:
            os.kill(old_pid, signal.SIGTERM)
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                try:
                    os.kill(old_pid, 0)
                except OSError:
                    stopped_old = True
                    break
                time.sleep(0.1)
        except OSError:
            pass
    # 若由 systemd 等外部守护自动拉起，稍作检查避免重复启动端口冲突
    if stopped_old:
        time.sleep(0.4)
        new_rt = read_json(directory / "runtime.json", {})
        if isinstance(new_rt, dict) and new_rt.get("pid") and new_rt.get("pid") != old_pid:
            return {
                "applied": True,
                "restarted": True,
                "managedExternally": True,
                "connectionPrefs": _public_connection_prefs(directory),
            }
    launched = _launch_desktop_app(directory)
    return {
        "applied": bool(launched.get("launched")),
        "restarted": stopped_old,
        "managedExternally": False,
        "error": launched.get("error"),
        "connectionPrefs": _public_connection_prefs(directory),
    }


def _drive_roots_status(directory, endpoint=None, *, allowed=None):
    override = drive_roots_override()
    if endpoint and "driveRootsOverride" in endpoint:
        # The service enforces its own environment. If only the host is
        # locked, show the service's effective disk setting without writing.
        if endpoint["driveRootsOverride"] is None and override is not None:
            return {"driveRootsAllowed": stored_drive_roots_allowed(directory), "driveRootsLocked": True}
        override = endpoint["driveRootsOverride"]
    if override is not None:
        return {"driveRootsAllowed": override is True, "driveRootsLocked": True}
    if allowed is not None:
        set_drive_roots_allowed(directory, allowed)
    return {"driveRootsAllowed": drive_roots_allowed(directory), "driveRootsLocked": False}


def dashboard(directory, store, instance, service, chat_path=None):
    projects, registry, plugins = [], "ready", []
    capabilities = {}
    drive_status = None
    try:
        data = (
            store.catalog(instance) if store else read_json(directory / "projects.json", {"projects": {}, "default": None})
        )
        drive_status = _drive_roots_status(directory, data.get("workspaceEndpoint") if store else None)
        capabilities = dict(data.get("capabilities", {}), workspaceAdd=bool(data.get("workspaceEndpoint")),
                            workspaceAddSsh=bool((data.get("workspaceEndpoint") or {}).get("sshAddSupported")),
                            workspacePick=bool(data.get("workspaceEndpoint")) and picker_available(),
                            workspaceRemove=bool(data.get("workspaceEndpoint")),
                            pathReveal=bool(data.get("revealSupported")) and desktop_available(),
                            fileCards=bool(data.get("fileCardsSupported")) and desktop_available()) if store else {}
        plugins = data.get("plugins", []) if store else []
        for name, p in list(data["projects"].items())[:64]:
            item = {
                "id": name,
                "path": p["root"],
                "tasks": list(p["tasks"])[:32],
                "isDefault": name == data.get("default"),
            }
            if not drive_status["driveRootsAllowed"] and is_drive_root(p["root"]):
                item["driveRootDisabled"] = True
            projects.append(item)
    except (OSError, KeyError, TypeError, ValueError, AttributeError):
        projects, registry = [], "unavailable"
    if store:
        capabilities["ownerNoteScopes"] = True
        capabilities["progressUpdates"] = True
        capabilities["mediaAttach"] = True
    capabilities["uiLanguage"] = True
    capabilities["launchDesktop"] = True
    capabilities["connectionSettings"] = True
    if sys.platform == "win32":
        from .desktop_ui import SingleInstanceGuard

        capabilities["desktopDrawer"] = SingleInstanceGuard.is_running(directory)
    else:
        capabilities["desktopDrawer"] = False
    # Only expose the preference. The endpoint, URL secret and tunnel token stay local.
    if sys.platform == "win32":
        prefs = read_json(directory / "desktop_prefs.json", {})
        capabilities["desktopSecretUrl"] = isinstance(prefs, dict) and prefs.get("authMode") == "secret-url"
    summary = store.dashboard(instance) if store else {
        "connections": [], "policies": [], "pendingCount": 0, "activeApprovalScopes": [],
        "activeCalls": [], "lastToolCall": None,
    }
    if capabilities.get("command"):
        for row in summary["policies"]:
            row["policy"].setdefault("command", "ask")
            row["policy"].setdefault("commandAllowPrefixes", [])
    return {
        "service": {"state": "ready" if instance else "offline", **service},
        "projects": projects,
        "registry": registry,
        "enforcement": "active" if store else "not_installed",
        "mode": "local",
        **(drive_status or _drive_roots_status(directory)),
        "plugins": plugins,
        "capabilities": capabilities,
        "connectionPrefs": _public_connection_prefs(directory),
        "uiLanguage": ui_language_payload(directory),
        "ownerNotes": store.list_notes(10) if store else [],
        "progressUpdates": store.list_progress(20) if store else [],
        "mediaAttachments": store.list_media_attachments(instance, chat_path=chat_path) if store else [],
        "chatSessions": store.list_chat_sessions(instance, chat_path=chat_path) if store else [],
        **summary,
    }


def dispatch(request, directory=None):
    try:
        directory = directory if directory is not None else state_dir()
        if not isinstance(request, dict) or type(request.get("v")) is not int or request["v"] != 1:
            return error("version", t("native.version", directory=directory))
        fields = {
            "dashboard.get": set(),
            "connections.name": {"cid", "name"},
            "projects.pick": set(),
            "projects.add": {"path"},
            "projects.addSsh": {"host", "remoteRoot"},
            "projects.remove": {"projectId"},
            "path.reveal": {"path"},
            "fileCards.resolve": {"fileRef", "chatPath"},
            "fileCards.reveal": {"fileRef", "chatPath"},
            "policy.save": {"projectId", "policy", "revision"},
            "approvals.list": set(),
            "approvals.decide": {"id", "decision"},
            "activity.list": {"cursor"},
            "calls.stop": {"id"},
            "notes.enqueue": {"text"},
            "notes.cancel": {"id"},
            "session.ticket": {"cid", "path"},
            "session.name": {"number", "name"},
            "session.mode": {"cid", "path", "mode"},
            "session.project": {"cid", "path", "project"},
            "prefs.setLanguage": {"lang"},
            "prefs.setDesktopSecretUrl": {"enabled"},
            "connection.save": set(),
            "connection.relayLogin": set(),
            "connection.apply": set(),
            "notify.send": {"title", "message"},
            "access.setDriveRoots": {"allowed"},
            "desktop.launch": set(),
            "desktop.openTab": {"tab"},
            "media.prepare": {"id"},
            "media.ack": {"id", "status"},
        }
        op = request.get("op")
        if not isinstance(op, str) or op not in fields:
            return error("unsupported", t("native.unsupported", directory=directory))
        if op == "dashboard.get" and "chatPath" in request:
            fields[op].add("chatPath")
        if op == "path.reveal" and "projectId" in request:
            fields[op].add("projectId")
        if op == "projects.pick" and "initialPath" in request:
            fields[op].add("initialPath")
        if op == "projects.add":
            fields[op] |= set(request) & {"name", "makeDefault"}
        if op == "projects.addSsh":
            fields[op] |= set(request) & {"user", "port", "name", "makeDefault"}
        if op == "notes.enqueue":
            fields[op] |= set(request) & {"mode", "cid", "from", "scope", "sessionPath"}
        if op == "session.ticket":
            fields[op] |= set(request) & {"draftToken", "lookupOnly"}
        if op == "approvals.list" and "cursor" in request:
            fields[op] = {"cursor"}
        if op in ("media.prepare", "media.ack") and "chatPath" in request:
            fields[op].add("chatPath")
        if op == "connection.save":
            fields[op] |= set(request) & {
                "mode", "tunnelProvider", "origin", "port", "authMode", "relayUrl",
                "tunnelToken", "relayToken", "clearTunnelToken", "clearRelayToken",
            }
        if op == "connection.relayLogin" and "relayUrl" in request:
            fields[op].add("relayUrl")
        if request.keys() != fields[op] | {"v", "op"}:
            return error("invalid_request", t("native.invalid_fields", directory=directory))
        if op == "notify.send":
            return {"v": 1, "ok": True, "data": _send_desktop_notification(request["title"], request["message"])}
        instance, service = health(directory)
        if op == "desktop.launch":
            if instance and str(service.get("origin") or "").lower().startswith("https://"):
                return {"v": 1, "ok": True, "data": {"launched": False, "alreadyRunning": True}}
            return {"v": 1, "ok": True, "data": _launch_desktop_app(directory)}
        if op == "desktop.openTab":
            tab = request.get("tab")
            if not isinstance(tab, str) or not tab or len(tab) > 128:
                return error("invalid_request", t("native.invalid_fields", directory=directory))
            if sys.platform != "win32":
                return {"v": 1, "ok": True, "data": {"opened": False}}
            from .desktop_ui import SingleInstanceGuard

            if not SingleInstanceGuard.is_running(directory):
                return {"v": 1, "ok": True, "data": {"opened": False}}
            SingleInstanceGuard(directory).signal_existing(tab=tab)
            return {"v": 1, "ok": True, "data": {"opened": True, "tab": tab}}
        path = directory / "control.sqlite3"
        store = Store(path, note_instance=instance) if instance and path.is_file() else None
        if op == "dashboard.get":
            chat_path = request.get("chatPath")
            if "chatPath" in request and (not isinstance(chat_path, str) or not chat_path.startswith("/")):
                return error("invalid_request", t("native.invalid_fields", directory=directory))
            data = dashboard(directory, store, instance, service, chat_path=chat_path)
        elif op == "prefs.setDesktopSecretUrl":
            if sys.platform != "win32" or type(request["enabled"]) is not bool:
                return error("invalid_request", t("native.invalid_fields", directory=directory))
            with state_lock(directory, name="desktop_prefs.lock", blocking=True):
                prefs_path = directory / "desktop_prefs.json"
                prefs = read_json(prefs_path, {})
                if not isinstance(prefs, dict):
                    return error("invalid_request", t("native.invalid_fields", directory=directory))
                prefs["authMode"] = "secret-url" if request["enabled"] else "oauth"
                write_json(prefs_path, prefs)
            data = {"enabled": request["enabled"]}
        elif op == "prefs.setLanguage":
            try:
                save_ui_lang_pref(directory, request["lang"])
            except ValueError as exc:
                return error("invalid_request", str(exc))
            data = {"uiLanguage": ui_language_payload(directory)}
        elif op == "connection.save":
            data = _save_connection_prefs(directory, request)
        elif op == "connection.relayLogin":
            data = _start_relay_login_process(directory, request.get("relayUrl") or "")
        elif op == "connection.apply":
            data = _apply_connection_prefs(directory)
        elif op == "access.setDriveRoots":
            if type(request["allowed"]) is not bool:
                return error("invalid_request", t("native.invalid_fields", directory=directory))
            endpoint = store.catalog(instance).get("workspaceEndpoint") if store else None
            data = _drive_roots_status(directory, endpoint, allowed=request["allowed"])
        elif not store:
            return error("unavailable", t("native.service_unavailable", directory=directory))
        elif op == "connections.name":
            data = store.set_connection_name(instance, request["cid"], request["name"])
        elif op == "session.ticket":
            if not store.catalog(instance).get("capabilities", {}).get("sessionTickets"):
                return error("unavailable", t("native.update_helper", directory=directory))
            lookup = request.get("lookupOnly", False)
            if type(lookup) is not bool:
                return error("invalid_request", t("native.invalid_lookup", directory=directory))
            data = store.chat_ticket(instance, request["cid"], request["path"], request.get("draftToken"),
                                     lookup_only=lookup)
        elif op == "session.name":
            data = store.set_session_name(instance, request["number"], request["name"])
        elif op == "session.mode":
            if not store.catalog(instance).get("capabilities", {}).get("sessionModes"):
                return error("unavailable", t("native.update_helper", directory=directory))
            data = store.set_chat_mode(instance, request["cid"], request["path"], request["mode"])
        elif op == "session.project":
            catalog = store.catalog(instance)
            if not catalog.get("capabilities", {}).get("sessionProjects"):
                return error("unavailable", t("native.update_helper", directory=directory))
            data = store.set_chat_project(
                instance, request["cid"], request["path"], request["project"],
                projects=catalog.get("projects"),
            )
        elif op == "notes.enqueue":
            data = {"note": store.enqueue_note(request["text"], cid=request.get("cid", "*"),
                                               mode=request.get("mode", "note"), sender=request.get("from", "owner"),
                                               session_path=request.get("sessionPath"), scope=request.get("scope"))}
        elif op == "notes.cancel":
            if not isinstance(request["id"], str):
                return error("invalid_request", t("native.note_id", directory=directory))
            data = {"note": store.cancel_note(request["id"])}
        elif op in ("fileCards.resolve", "fileCards.reveal"):
            catalog = store.catalog(instance)
            if not catalog.get("fileCardsSupported"):
                return error("unavailable", t("workspace.update_helper", directory=directory))
            message = {"op": "fileCards.resolve", "fileRef": request["fileRef"], "chatPath": request["chatPath"]}
            target = native_workspace_request(catalog, message, directory=directory)
            data = show_target(target, directory=directory) if op == "fileCards.reveal" else target
        elif op == "path.reveal":
            catalog = store.catalog(instance)
            if not catalog.get("revealSupported"):
                return error("unavailable", t("workspace.update_helper", directory=directory))
            message = {"op": op, "path": request["path"], "projectId": request.get("projectId")}
            target = native_workspace_request(catalog, message, directory=directory)
            data = show_target(target, directory=directory)
        elif op == "projects.pick":
            data = pick_directory(request.get("initialPath"), directory=directory)
        elif op == "projects.add":
            data = native_add(store.catalog(instance), request, directory=directory)
        elif op == "projects.addSsh":
            data = native_add_ssh(store.catalog(instance), request, directory=directory)
        elif op == "projects.remove":
            data = native_remove(store.catalog(instance), request, directory=directory)
        elif op == "policy.save":
            catalog = store.catalog(instance)
            data = store.save(
                request["projectId"], request["policy"], request["revision"], catalog["projects"],
                {item["permissionKey"] for item in catalog.get("plugins", [])},
                commands=bool(catalog.get("capabilities", {}).get("command")),
            )
        elif op == "calls.stop":
            data = store.stop_call(instance, request["id"])
        elif op == "approvals.list":
            data = store.approvals(request.get("cursor"))
        elif op == "approvals.decide":
            data = store.decide(request["id"], request["decision"], instance=instance)
        elif op == "media.prepare":
            item = store.prepare_media(instance, request["id"], chat_path=request.get("chatPath"))
            port = service.get("port")
            if not isinstance(port, int) or port <= 0:
                return error("unavailable", t("native.service_unavailable", directory=directory))
            data = {
                **item,
                "port": port,
                "url": f"http://127.0.0.1:{port}/internal/media/{item['id']}",
            }
        elif op == "media.ack":
            data = store.ack_media(instance, request["id"], request["status"], chat_path=request.get("chatPath"))
        else:
            data = store.activity(request["cursor"])
        return {"v": 1, "ok": True, "data": data}
    except (Problem, WorkspaceError, RevealError) as exc:
        return error(exc.code, str(exc))
    except (TypeError, ValueError, KeyError, RecursionError):
        return error("invalid_request", t("native.invalid_data", directory=directory))
    except (OSError, sqlite3.Error):
        return error("unavailable", t("native.control_unavailable", directory=directory))


def _send_desktop_notification(title, message):
    if not isinstance(title, str) or not isinstance(message, str):
        raise Problem("invalid_request", "Notification title and message must be strings.")
    clean_title = " ".join(title.split())[:120] or "Gemini Bridge"
    clean_message = " ".join(message.split())[:300]
    if sys.platform != "darwin":
        return {"sent": False, "backend": "unsupported"}
    script = 'display notification (item 2 of argv) with title (item 1 of argv)'
    try:
        subprocess.run(
            ["/usr/bin/osascript", "-e", "on run argv", "-e", script, "-e", "end run", clean_title, clean_message],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=3, check=True,
        )
    except (OSError, subprocess.SubprocessError):
        return {"sent": False, "backend": "osascript_failed"}
    return {"sent": True, "backend": "osascript"}


def _launch_desktop_app(directory):
    from pathlib import Path

    exe = Path(sys.executable)
    if sys.platform == "win32" and exe.name.lower() == "python.exe":
        pythonw = exe.with_name("pythonw.exe")
        if pythonw.is_file():
            exe = pythonw
    if sys.platform == "win32":
        cmd = [str(exe), "-m", "gemini_bridge", "app", "--mode", "tunnel", "--start-hidden"]
    else:
        cmd = [str(exe), "-m", "gemini_bridge", "start"]
    env = os.environ.copy()
    if directory is not None:
        env["GEMINI_BRIDGE_STATE_DIR"] = str(directory)
    kwargs = {
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "close_fds": True,
        "env": env,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = (
            getattr(subprocess, "DETACHED_PROCESS", 0)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            | getattr(subprocess, "CREATE_NO_WINDOW", 0)
        )
    else:
        kwargs["start_new_session"] = True
    try:
        subprocess.Popen(cmd, **kwargs)
    except OSError as exc:
        return {"launched": False, "alreadyRunning": False, "error": str(exc)}
    return {"launched": True, "alreadyRunning": False}


def error(code, message):
    return {"v": 1, "ok": False, "error": {"code": code, "message": message}}


def send(out, reply):
    payload = json.dumps(reply, ensure_ascii=False).encode("utf-8")
    if len(payload) > MAX_REPLY:
        payload = json.dumps(error("too_large", t("native.too_large", directory=state_dir()))).encode()
    out.write(struct.pack("=I", len(payload)) + payload)
    out.flush()


def serve_frames(source, out):
    while header := source.read(4):
        if len(header) != 4:
            return
        length = struct.unpack("=I", header)[0]
        if not 0 < length <= MAX_REQUEST:
            send(out, error("bad_length", t("native.bad_length", directory=state_dir())))
            return
        message = source.read(length)
        if len(message) != length:
            return
        try:
            request = json.loads(message)
        except (ValueError, RecursionError):
            send(out, error("invalid_json", t("native.invalid_json", directory=state_dir())))
            continue
        send(out, dispatch(request))


def main():
    if sys.platform == "win32":
        import msvcrt
        import os
        for stream in (sys.stdin, sys.stdout):
            msvcrt.setmode(stream.fileno(), os.O_BINARY)
    serve_frames(sys.stdin.buffer, sys.stdout.buffer)


if __name__ == "__main__":
    main()
