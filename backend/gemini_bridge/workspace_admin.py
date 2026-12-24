"""Private native-host channel for adding workspace directories while MCP is running."""
import asyncio
from contextlib import asynccontextmanager
import hashlib
import json
import logging
from pathlib import Path
import re
import secrets
import socket
import subprocess

from .files import allow_new_unc
from .i18n import t
from .path_reveal import RevealError, resolve_target
from .platform_files import unc_anchor
from .settings import drive_roots_allowed, drive_roots_override, is_drive_root
from .ssh_transport import SshManager, is_ssh_spec, ssh_uri, ssh_workspace_name, validate_ssh_config

LIMIT = 8192
NAME = re.compile(r"[a-zA-Z0-9_-]{1,64}")
log = logging.getLogger(__name__)


class WorkspaceError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def workspace_root(value, guard, protected, *, directory=None):
    if not isinstance(value, str) or not Path(value).is_absolute() or "\0" in value or len(value) > 4096:
        raise WorkspaceError("invalid_path", t("workspace.absolute_path", directory=directory))
    try:
        root = guard(value)
        if root.is_dir() and is_drive_root(root):
            # Drive roots are rejected by default; the owner must allow whole-disk access in the extension settings first.
            if drive_roots_allowed(directory):
                return root
            raise WorkspaceError("drive_root_disabled", t("workspace.drive_root_disabled", directory=directory))
        suitable = root.is_dir() and not Path.home().is_relative_to(root)
        if suitable and not any(p.is_relative_to(root) for p in protected):
            return root
    except WorkspaceError:
        raise
    except (OSError, ValueError, RuntimeError):
        pass
    raise WorkspaceError("invalid_path", t("workspace.unsuitable_directory", directory=directory))


def workspace_name(root):
    anchor = unc_anchor(root)
    if anchor is not None and Path(root) == Path(anchor):
        parts = [p for p in anchor.strip("\\").split("\\") if p]
        if len(parts) >= 2:
            share_id = re.sub(r"[^a-zA-Z0-9_-]+", "-", parts[1]).strip("-")
            if share_id:
                return share_id
            combined = re.sub(r"[^a-zA-Z0-9_-]+", "-", f"smb-{parts[0]}-{parts[1]}").strip("-")
            if combined:
                return combined
    if is_drive_root(root) or (Path(root).is_absolute() and Path(root) == Path(Path(root).anchor)):
        drive = Path(root).drive
        if drive and drive[0].isalpha():
            return "drive-" + drive[0].upper()
        return "root"
    return re.sub(r"[^a-zA-Z0-9_-]+", "-", root.name).strip("-")


def registered_workspace(root, entries, guard, *, directory, replacing=None):
    """Return an exact registration; reject a second owner for a linked checkout."""
    roots = {
        guard(spec["root"]): name
        for name, spec in entries.items()
        if name != replacing and not is_ssh_spec(spec)
    }
    if root in roots:
        return roots[root]
    # Every checkout (including one with a .git file) lists the entire worktree
    # group. Do not ask Git about plain subdirectories: it would find a parent repo.
    if roots and (root / ".git").exists():
        from .project_registry import git_checkouts
        try:
            checkouts = git_checkouts(root, guard)
        except (OSError, subprocess.SubprocessError) as exc:
            raise WorkspaceError("invalid_path", t("workspace.unsuitable_directory", directory=directory)) from exc
        for checkout in checkouts:
            if checkout in roots:
                message = t("desktop.workspace_overlap", directory=directory, name=roots[checkout])
                raise WorkspaceError("project_conflict", message)
    return None


def revoke_workspace_access(store, db, project_id):
    rows = db.execute(
        "SELECT * FROM approvals WHERE project=? AND status IN ('pending','approved')", (project_id,)
    ).fetchall()
    if rows:
        reason = t("workspace.access_revoked", directory=Path(store.path).parent)
        for row in rows:
            store.finish(db, row, "stale", reason)
    db.execute("DELETE FROM policies WHERE project=?", (project_id,))
    db.execute(
        "UPDATE chat_sessions SET project=NULL, revision=revision+1 WHERE project=?",
        (project_id,),
    )


def native_add(catalog, request, *, directory=None):
    message = {k: request[k] for k in ("path", "name", "makeDefault") if k in request}
    return native_workspace_request(catalog, message, directory=directory)


def native_add_ssh(catalog, request, *, directory=None):
    if not (catalog.get("workspaceEndpoint") or {}).get("sshAddSupported"):
        raise WorkspaceError("unavailable", t("workspace.update_helper", directory=directory))
    name = request.get("name", "")
    make_default = request.get("makeDefault", False)
    if not isinstance(name, str) or (name and not NAME.fullmatch(name)):
        raise WorkspaceError("invalid_name", t("workspace.id_format", directory=directory))
    if type(make_default) is not bool:
        raise WorkspaceError("invalid_request", t("workspace.default_boolean", directory=directory))
    try:
        cfg = validate_ssh_config(request["host"], request["remoteRoot"],
                                  user=request.get("user"), port=request.get("port"))
    except ValueError as exc:
        raise WorkspaceError("invalid_path", str(exc)) from exc
    manager = SshManager()
    try:
        info = manager.probe(cfg, timeout=12)
    except (OSError, ValueError) as exc:
        raise WorkspaceError("ssh_connection_failed", t("workspace.ssh_connection_failed", directory=directory,
                                                         detail=str(exc)[:500])) from exc
    finally:
        manager.close_all()
    if info.get("is_dir") is not True:
        raise WorkspaceError("invalid_path", t("workspace.ssh_directory_missing", directory=directory))
    return native_workspace_request(catalog, {
        "op": "projects.addSsh", "host": cfg["host"], "remoteRoot": cfg["remote_root"],
        "user": cfg["user"], "port": cfg["port"], "name": name, "makeDefault": make_default,
    }, directory=directory)


def native_remove(catalog, request, *, directory=None):
    message = {"op": "projects.remove", "projectId": request["projectId"]}
    return native_workspace_request(catalog, message, directory=directory)


def native_workspace_request(catalog, message, *, directory=None):
    endpoint = catalog.get("workspaceEndpoint")
    if not endpoint:
        raise WorkspaceError("unavailable", t("workspace.update_helper", directory=directory))
    message["key"] = endpoint["key"]
    with socket.create_connection(("127.0.0.1", endpoint["port"]), timeout=8) as sock:
        sock.sendall(json.dumps(message, ensure_ascii=False).encode() + b"\n")
        with sock.makefile("rb") as stream:
            try:
                reply = json.loads(stream.readline(LIMIT + 1))
            except (ValueError, UnicodeError):
                raise WorkspaceError("unavailable", t("workspace.connection_changed", directory=directory)) from None
    if "error" in reply:
        raise WorkspaceError(**reply["error"])
    return reply["data"]


class WorkspaceAdmin:
    def __init__(self, projects, store, instance, registry, write_json, *, overlay=None, on_default=None, account_access=None,
                 file_cards=None):
        self.projects = projects
        self.store = store
        self.directory = Path(store.path).parent
        self.instance = instance
        self.registry = registry
        self.overlay = overlay
        self.write_json = write_json
        self.on_default = on_default
        self.account_access = account_access
        self.file_cards = file_cards
        self.key = secrets.token_hex(32)
        self.lock = asyncio.Lock()
        self.running = False

    def _update_catalog(self, db, **changes):
        row = db.execute("SELECT data FROM catalogs WHERE instance=?", (self.instance,)).fetchone()
        catalog = json.loads(row[0])
        catalog.update(changes)
        db.execute("UPDATE catalogs SET data=? WHERE instance=?", (json.dumps(catalog), self.instance))

    @asynccontextmanager
    async def listen(self):
        server = await asyncio.start_server(self._handle, "127.0.0.1", 0, limit=LIMIT + 256)
        async with server:
            # A browser-launched native host need not inherit the service's environment.
            endpoint = {"port": server.sockets[0].getsockname()[1], "key": self.key,
                        "driveRootsOverride": drive_roots_override(), "sshAddSupported": True}
            with self.store.tx() as db:
                self._update_catalog(db, workspaceEndpoint=endpoint, revealSupported=True,
                                     fileCardsSupported=self.file_cards is not None)
            self.running = True
            try:
                yield
            finally:
                self.running = False
                server.close()
                async with self.lock:
                    with self.store.tx() as db:
                        self._update_catalog(db, workspaceEndpoint=None, revealSupported=False,
                                             fileCardsSupported=False)

    async def _handle(self, reader, writer):
        try:
            try:
                async with asyncio.timeout(5):
                    request = json.loads(await reader.readline())
                if not isinstance(request, dict) or not isinstance(request.get("key"), str):
                    return
                if not secrets.compare_digest(request.pop("key").encode(), self.key.encode()):
                    return
                action = request.pop("op", "projects.add")
                if action == "path.reveal":
                    fields, required_key = {"path", "projectId"}, "path"
                elif action == "fileCards.resolve":
                    fields, required_key = {"fileRef", "chatPath"}, "fileRef"
                elif action == "projects.remove":
                    fields, required_key = {"projectId"}, "projectId"
                elif action == "projects.add":
                    fields, required_key = {"path", "name", "makeDefault"}, "path"
                elif action == "projects.addSsh":
                    fields, required_key = {"host", "remoteRoot", "user", "port", "python", "name", "makeDefault", "replace"}, "host"
                else:
                    raise WorkspaceError("invalid_request", t("workspace.invalid_request", directory=self.directory))
                if required_key not in request or set(request) - fields:
                    raise WorkspaceError("invalid_request", t("workspace.invalid_request", directory=self.directory))
                async with self.lock:
                    if not self.running:
                        raise WorkspaceError("unavailable", t("workspace.shutting_down", directory=self.directory))
                    if action == "path.reveal":
                        data = await asyncio.to_thread(self.resolve_reveal, request)
                    elif action == "fileCards.resolve":
                        data = await asyncio.to_thread(self.resolve_file_card, request)
                    elif action == "projects.remove":
                        data = await asyncio.to_thread(self.remove, request["projectId"])
                    elif action == "projects.addSsh":
                        data = await asyncio.to_thread(
                            self.add_ssh,
                            request["host"],
                            request.get("remoteRoot", ""),
                            name=request.get("name", ""),
                            user=request.get("user"),
                            port=request.get("port"),
                            python_bin=request.get("python") or "python3",
                            make_default=request.get("makeDefault", False),
                            replace=request.get("replace", False),
                        )
                    else:
                        data = await asyncio.to_thread(self.add, request["path"], request.get("name", ""),
                                                       request.get("makeDefault", False))
                result = {"data": data}
            except (WorkspaceError, RevealError) as exc:
                result = {"error": {"code": exc.code, "message": str(exc)}}
            except (ValueError, TimeoutError, ConnectionError):
                return
            except Exception:
                log.exception("Workspace registration failed")
                message = t("workspace.save_failed", directory=self.directory)
                result = {"error": {"code": "unavailable", "message": message}}
            writer.write(json.dumps(result, ensure_ascii=False).encode() + b"\n")
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    def resolve_reveal(self, request):
        account_access = self.account_access is not None and self.account_access()
        return resolve_target(request["path"], request.get("projectId"), self.projects,
                              account_access=account_access, directory=self.directory)

    def resolve_file_card(self, request):
        path = self.file_cards.path_for(request["fileRef"], request.get("chatPath")) if self.file_cards else None
        if path is None:
            raise RevealError("not_found", t("reveal.not_found", directory=self.directory))
        target = self.resolve_reveal({"path": path})
        if target["path"] != path:
            raise RevealError("invalid_path", t("reveal.path_changed", directory=self.directory))
        return target

    def _persist_projects(self, current, entries, default, *, on_tx=None, remove_base_check=None):
        updated = dict(current, projects=entries, default=default)
        disk = json.loads(self.registry.read_text(encoding="utf-8"))
        if remove_base_check and self.overlay is not None and remove_base_check in disk["projects"]:
            raise WorkspaceError("project_conflict", t("workspace.base_workspace", directory=self.directory))
        target = self.registry
        output = updated
        if self.overlay is not None:
            target = self.overlay
            extra = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}
            output = dict(extra, projects={k: v for k, v in entries.items() if k not in disk["projects"]},
                          default=default)
            disk = dict(disk, projects=disk["projects"] | extra.get("projects", {}),
                        default=extra.get("default") or disk["default"])
        if disk != current and disk != updated:
            raise WorkspaceError("project_conflict", t("workspace.config_changed", directory=self.directory))
        if disk != updated:
            self.write_json(target, output)
        with self.store.tx() as db:
            self._update_catalog(db, projects=entries, default=default)
            if on_tx:
                on_tx(db)
        self.projects.config = updated

    def add(self, path, name="", make_default=False):
        if type(make_default) is not bool:
            raise WorkspaceError("invalid_request", t("workspace.default_boolean", directory=self.directory))
        if not isinstance(name, str) or (name and not NAME.fullmatch(name)):
            raise WorkspaceError("invalid_name", t("workspace.id_format", directory=self.directory))
        current = self.projects.config
        entries = dict(current["projects"])
        token = allow_new_unc.set(True)
        try:
            root = workspace_root(path, self.projects.guard, self.projects.protected, directory=self.directory)
            existing = registered_workspace(root, entries, self.projects.guard, directory=self.directory)
        finally:
            allow_new_unc.reset(token)
        if existing:
            name = existing
        else:
            name = name or workspace_name(root)[:64]
            name = name or "project-" + hashlib.sha256(str(root).encode()).hexdigest()[:8]
            if len(entries) >= 64 or name in entries:
                raise WorkspaceError("project_conflict", t("workspace.id_conflict", directory=self.directory))
            entries[name] = {"root": str(root), "instructions": [], "tasks": {}}
        default = name if make_default or current["default"] is None else current["default"]

        def on_tx(db):
            if not existing:
                revoke_workspace_access(self.store, db, name)
            if make_default and self.on_default:
                self.on_default(db, name)

        self._persist_projects(current, entries, default, on_tx=on_tx)
        return {"id": name, "path": str(root), "tasks": list(entries[name]["tasks"]), "isDefault": name == default}

    def add_ssh(
        self,
        host,
        remote_root,
        *,
        name="",
        user=None,
        port=None,
        python_bin="python3",
        make_default=False,
        replace=False,
    ):
        if type(make_default) is not bool or type(replace) is not bool:
            raise WorkspaceError("invalid_request", t("workspace.default_boolean", directory=self.directory))
        if not isinstance(name, str) or (name and not NAME.fullmatch(name)):
            raise WorkspaceError("invalid_name", t("workspace.id_format", directory=self.directory))
        try:
            cfg = validate_ssh_config(host, remote_root, user=user, port=port, python_bin=python_bin)
        except ValueError as exc:
            raise WorkspaceError("invalid_path", str(exc)) from exc
        uri = ssh_uri(cfg)
        current = self.projects.config
        entries = dict(current["projects"])
        existing = next(
            (proj for proj, spec in entries.items() if is_ssh_spec(spec) and spec.get("root") == uri),
            None,
        )
        if existing and not replace:
            name = existing
            reset_access = False
        else:
            name = name or ssh_workspace_name(cfg["host"], cfg["remote_root"])
            if not NAME.fullmatch(name):
                raise WorkspaceError("invalid_name", t("workspace.id_format", directory=self.directory))
            if (name in entries and not replace) or (name not in entries and len(entries) >= 64):
                raise WorkspaceError("project_conflict", t("workspace.id_conflict", directory=self.directory))
            reset_access = name not in entries
            entries[name] = {
                "kind": "ssh",
                "root": uri,
                "ssh": cfg,
                "instructions": [],
                "tasks": {},
            }
        default = name if make_default or current["default"] is None else current["default"]

        def on_tx(db):
            if reset_access:
                revoke_workspace_access(self.store, db, name)
            if make_default and self.on_default:
                self.on_default(db, name)

        self._persist_projects(current, entries, default, on_tx=on_tx)
        return {"id": name, "path": uri, "kind": "ssh", "tasks": list(entries[name]["tasks"]), "isDefault": name == default}

    def remove(self, project_id):
        """从已登记工作区列表中移除指定项目（不删除磁盘上的任何真实目录与文件）。"""
        if not isinstance(project_id, str) or not NAME.fullmatch(project_id):
            raise WorkspaceError("invalid_name", t("workspace.invalid_id", directory=self.directory))
        current = self.projects.config
        entries = dict(current["projects"])
        if project_id not in entries:
            message = t("workspace.not_found", directory=self.directory, project_id=project_id)
            raise WorkspaceError("not_found", message)
        del entries[project_id]
        default = next(iter(entries), None) if current.get("default") == project_id else current.get("default")

        def on_tx(db):
            revoke_workspace_access(self.store, db, project_id)

        self._persist_projects(current, entries, default, on_tx=on_tx, remove_base_check=project_id)
        return {"removedId": project_id, "defaultProjectId": default, "projectsCount": len(entries)}
