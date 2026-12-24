"""MCP authorization and single-use execution. Owner decisions are local Native Messaging only."""

import asyncio
from collections import deque
import contextlib
import contextvars
import hashlib
import json
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, Literal

from mcp import types
from mcp.server.auth.middleware.auth_context import get_access_token
from mcp.server.fastmcp import FastMCP

from .agent_cli_adapters import approval_notice, prepare_dispatch, reply_session
from .control_store import CHAT_PATH, Problem, Store
from .files import before_publish, excluded_roots, path_bindings
from .i18n import t
from .permission_scope import FILES, PROJECT_TOOLS, Resolver, Scope, current_session, file_stamp, preview
from .settings import drive_roots_allowed, is_drive_root

active_call = contextvars.ContextVar("bridge_authorized_call")
logger = logging.getLogger(__name__)
executing_job = contextvars.ContextVar("bridge_executing_job", default=None)
secret_url_subject = contextvars.ContextVar("bridge_secret_url_subject", default=None)
_ACTIVE_APPROVAL_STATES = ("pending", "approved", "running")
_MAX_APPROVAL_WAIT_SECONDS = 45.0
_PROGRESS_HINT_CALLS = 12
_PROGRESS_HINT_SECONDS = 90.0
_PROGRESS_HINT_EXEMPT = frozenset({
    "report_progress",
    "approval_status",
    "cancel_approval",
    "command_status",
    "task_status",
    "power_status",
})
_NON_MUTATING_PERMISSIONS = frozenset({"read", "screen"})
_READ_ONLY_STATUS_TOOLS = frozenset({"command_status", "task_status", "power_status"})
_MAX_CONCURRENCY_DIAGNOSTICS = 50


def resolve_approval_wait_seconds(explicit: float | None = None) -> float:
    """Return bounded seconds to wait for local owner approval before returning pending."""
    if explicit is not None:
        return max(0.0, min(float(explicit), _MAX_APPROVAL_WAIT_SECONDS))
    raw = os.environ.get("GEMINI_BRIDGE_APPROVAL_WAIT_SECONDS", "0").strip()
    try:
        value = float(raw)
    except ValueError:
        return 0.0
    return max(0.0, min(value, _MAX_APPROVAL_WAIT_SECONDS))


class ProtectedMCP(FastMCP):
    async def list_tools(self):
        tools = await super().list_tools()
        receipt = {
            "type": "object",
            "required": ["id", "status", "next"],
            "properties": {
                "id": {"type": "string"},
                "status": {"const": "pending"},
                "next": {"type": "string"},
                "reason": {"type": "string"},
            },
        }
        messages = {"type": "array", "items": {"type": "object", "properties": {
            "from": {"type": "string", "description": "留言来源署名，如 owner 或本机脚本名称。"},
        }}}
        progress_hint = {"type": "string", "description": "Optional reminder to call report_progress in parallel during multi-step work."}
        interrupted = {
            "type": "object", "required": ["interrupted_by_owner", "_owner_messages"],
            "properties": {"interrupted_by_owner": {"const": True}, "_owner_messages": messages},
        }
        for tool in tools:
            tool.inputSchema = {**tool.inputSchema, "properties": {
                **tool.inputSchema.get("properties", {}),
                "session_id": {"type": "string", "description": "本聊天的会话编号（当用户消息中包含「会话编号：...」时原样填入）。"},
            }}
            if tool.outputSchema:
                original = dict(tool.outputSchema)
                definitions = original.pop("$defs", None)
                original["properties"] = {
                    **original.get("properties", {}),
                    "_owner_messages": messages,
                    "_progress_hint": progress_hint,
                }
                variants = [original, interrupted]
                if tool.name not in ("approval_status", "cancel_approval", "report_progress"):
                    variants.append(receipt)
                tool.outputSchema = {"type": "object", "anyOf": variants}
                if definitions is not None:
                    tool.outputSchema["$defs"] = definitions
        return tools

    async def call_tool(self, name, arguments):
        token = get_access_token()
        subject = token.subject if token else secret_url_subject.get()
        if not subject:
            permissions = getattr(self, "permissions", None)
            directory = permissions.store.directory if permissions is not None else None
            raise PermissionError(t("permission.authentication_required", directory=directory))
        if name == "run_command" and (cancellation := getattr(self, "command_cancellation", None)):
            request_id = self._mcp_server.request_context.request_id
            return await cancellation.track(
                subject, request_id, lambda: self.permissions.call(subject, name, arguments)
            )
        return await self.permissions.call(subject, name, arguments)


class Permissions:
    def __init__(self, mcp, projects, auth, path, plugins, *, approval_wait: float | None = None, private_cid=None):
        self.mcp, self.projects, self.auth = mcp, projects, auth
        self.approval_wait = approval_wait
        self.instance = auth.issuer
        self.store = Store(path, note_instance=self.instance)
        self.plugins = plugins
        self.resolver = Resolver(projects, self.store, plugins.tools)
        self.instruction_deliveries = {}
        auth.ticket_binding = self.ticket_binding
        mcp.permissions = self
        self.local_jobs = {}
        self.background_jobs = set()
        self._progress_cadence = {}
        self._progress_lock = threading.Lock()
        self._mutation_lock = threading.Lock()
        self._inflight_mutations = {}
        self._mutation_seq = 0
        self._concurrency_events = deque(maxlen=_MAX_CONCURRENCY_DIAGNOSTICS)
        self.links = None
        self.sync_links()
        self.store.register_catalog(self.instance, dict(projects.config, plugins=plugins.metadata, capabilities=plugins.capabilities),
                                    self.links, private_cid=private_cid)

        @mcp.tool(annotations=types.ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
        def approval_status(id: str) -> dict:
            """Query your one-time request by ID. A succeeded request includes its result."""
            raise RuntimeError(self._text("permission.authentication_required"))

        @mcp.tool(annotations=types.ToolAnnotations(readOnlyHint=False, destructiveHint=False, openWorldHint=False))
        def cancel_approval(id: str) -> dict:
            """Cancel your pending request before the owner decides it."""
            raise RuntimeError(self._text("permission.authentication_required"))

        @mcp.tool(annotations=types.ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
        def report_progress(
            summary: str,
            stage: Literal["explore", "plan", "edit", "verify", "blocked"] = "explore",
            step: str | None = None,
            plan: list[dict[str, Any]] | None = None,
            need_attention: bool = False,
        ) -> dict:
            """Gemini Web browser-extension HUD only (仅限 Gemini 网页版浏览器扩展进度卡片使用；桌面客户端 App 无需调用): publish a concise mid-turn status update and step checklist without approval. Skip on Gemini desktop app where the HUD is unavailable. Returns a minimal acknowledgement (`{id, ok}`) plus any queued `_owner_messages`."""
            raise RuntimeError(self._text("permission.authentication_required"))

    @staticmethod
    def current_call():
        return active_call.get()

    def _text(self, key):
        return t(key, directory=self.store.directory)

    def pending_steer(self, cid):
        # Only peek here; the normal result path claims and delivers notes once.
        session = current_session.get()
        with self.store.read_tx() as db:
            return self.store.pending_steer(
                db, self._session_cid(cid, session), time.time(), session["token"] if session else None
            )

    def prepare_command(self, cid, command):
        directory = str(Path(self.store.path).resolve().parent)
        return prepare_dispatch(self.store, cid, command, ["gemini-bridge", "reply", "--state-dir", directory],
                                {"GEMINI_BRIDGE_STATE_DIR": directory})

    def sync_links(self):
        links = self.auth.connections()
        if links != self.links:
            self.store.sync_links(self.instance, links)
            self.links = links

    def identity(self, cid):
        self.sync_links()
        if cid not in self.links:
            raise PermissionError(self._text("permission.connection_expired"))

    def power_grant(self):
        cid, scope, revision = active_call.get()

        def still_allowed():
            if cid not in self.auth.connections():
                return False
            with self.store.read_tx() as db:
                current, policy = self.store.policy(db, cid, scope.project)
            return revision == current and scope.mode(policy) != "deny"

        return (cid, scope.project), still_allowed

    def target_allowed(self, path, scope):
        return str(path) in scope.targets or self.plugins.allows_download(Path(path), scope.permissions)

    def ticket_binding(self, path):
        cid, scope, revision = active_call.get()
        if not self.target_allowed(path, scope):
            raise PermissionError(self._text("permission.transfer_target_changed"))
        binding = {
            "cid": cid,
            "project": scope.project,
            "rights": scope.permissions,
            "revision": revision,
            "stamp": file_stamp(Path(path)),
        }
        session = current_session.get()
        if isinstance(session, dict) and session.get("token"):
            binding["session"] = {
                "token": session["token"],
                "revision": session["revision"],
                "mode": session["mode"],
            }
        return binding

    def verify_ticket(self, info):
        b = info.get("binding")
        if not b or b["cid"] not in self.auth.connections():
            raise PermissionError(self._text("permission.transfer_expired"))
        sess_binding = b.get("session")
        with self.store.read_tx() as db:
            revision, policy = self.store.policy(db, b["cid"], b["project"])
            cur_sess = (
                self.store.resolve_chat_session(db, b["cid"], sess_binding.get("token"))
                if isinstance(sess_binding, dict) and sess_binding.get("token")
                else None
            )
        path = Path(info["path"])
        generated = self.plugins.allows_download(path, b["rights"])
        if generated:
            self.resolver.select(b["project"])
        if not generated and self.resolver.owner(path) != b["project"]:
            raise PermissionError(self._text("permission.transfer_project_changed"))
        scope = Scope(b["project"], tuple(b["rights"]), [], "")
        project_mode = scope.mode(policy)
        session_invalid = False
        if isinstance(sess_binding, dict) and sess_binding.get("token"):
            if (
                not cur_sess
                or cur_sess["revision"] != sess_binding.get("revision")
                or cur_sess["mode"] != sess_binding.get("mode")
                or self.effective_mode(project_mode, scope, cur_sess["mode"])[0] == "deny"
            ):
                session_invalid = True
        if (
            path.resolve() != path
            or file_stamp(path) != b["stamp"]
            or revision != b["revision"]
            or project_mode == "deny"
            or session_invalid
        ):
            raise PermissionError(self._text("permission.transfer_target_or_grant_changed"))

    @staticmethod
    def effective_mode(project_mode, scope, session_mode, *, lang=None):
        if project_mode == "deny":
            return "deny", None
        if not session_mode or session_mode == "inherit":
            return project_mode, None
        if session_mode == "disabled":
            return "deny", t("permission.session_disabled", lang=lang)
        is_read_only = scope.permissions == ("read",)
        if session_mode == "readonly":
            if is_read_only:
                return project_mode, None
            return "deny", t("permission.session_readonly", lang=lang)
        if session_mode == "ask":
            if not is_read_only and project_mode == "allow":
                return "ask", None
            return project_mode, None
        return project_mode, None

    @staticmethod
    def _session_cid(cid, session):
        return session["cid"] if session else cid

    @staticmethod
    def _is_mutating_permissions(permissions) -> bool:
        return any(perm not in _NON_MUTATING_PERMISSIONS for perm in (permissions or ()))

    @classmethod
    def _is_mutating_call(cls, scope, name=None) -> bool:
        if name in _READ_ONLY_STATUS_TOOLS:
            return False
        return cls._is_mutating_permissions(getattr(scope, "permissions", ()))

    def _mutation_session_key(self, cid, session):
        if not isinstance(session, dict):
            return None
        token = session.get("token")
        if not isinstance(token, str) or not token:
            return None
        return (self._session_cid(cid, session), token)

    def _active_mutating_approval_tools(self, db, cid, session) -> list[str]:
        token = session.get("token") if isinstance(session, dict) else None
        if not isinstance(token, str) or not token:
            return []
        self.store.expire(db)
        now = time.time()
        rows = db.execute(
            "SELECT id, instance, cid, action, snapshot, session_token, status, expires FROM approvals "
            "WHERE instance=? AND status IN ('pending','approved','running') "
            "AND (status='running' OR expires>?) "
            "AND (session_token=? OR (session_token IS NULL AND snapshot LIKE ?))",
            (self.instance, now, token, f"%{token}%"),
        ).fetchall()
        tools = []
        for row in rows:
            row_token = row["session_token"]
            snap = None
            if row["snapshot"]:
                try:
                    snap = json.loads(row["snapshot"])
                except ValueError:
                    snap = None
            if row_token is None and isinstance(snap, dict) and isinstance(snap.get("session"), dict):
                row_token = snap["session"].get("token")
            if row_token != token:
                continue
            if not self.store.approval_accessible(db, row, cid, session=session):
                continue
            if row["action"] in _READ_ONLY_STATUS_TOOLS:
                continue
            if isinstance(snap, dict) and "permissions" in snap:
                if not self._is_mutating_permissions(snap.get("permissions")):
                    continue
            tools.append(row["action"])
        return tools

    def _enter_mutation_guard(self, db, cid, name, scope, session):
        """Atomically check for same-session overlapping mutations and claim an in-flight slot."""
        session_key = self._mutation_session_key(cid, session)
        if session_key is None or not self._is_mutating_call(scope, name):
            return None, None, [], False
        pending_tools = self._active_mutating_approval_tools(db, cid, session)
        with self._mutation_lock:
            inflight = self._inflight_mutations.get(session_key)
            inflight_tools = list(inflight.values()) if inflight else []
            self._mutation_seq += 1
            slot_id = self._mutation_seq
            if inflight is None:
                self._inflight_mutations[session_key] = {slot_id: name}
            else:
                inflight[slot_id] = name
        overlap_tools = sorted(set(inflight_tools) | set(pending_tools))
        return session_key, slot_id, overlap_tools, bool(pending_tools)

    def _leave_mutation_guard(self, session_key, slot_id):
        if session_key is None or slot_id is None:
            return
        with self._mutation_lock:
            inflight = self._inflight_mutations.get(session_key)
            if inflight is not None:
                inflight.pop(slot_id, None)
                if not inflight:
                    self._inflight_mutations.pop(session_key, None)

    def _record_concurrency_diagnostic(self, name, overlap_tools, *, escalated, pending_approval):
        now = time.time()
        entry = {
            "timestamp": now,
            "tool": name,
            "active_tools": list(overlap_tools),
            "escalated": bool(escalated),
            "pending_approval": bool(pending_approval),
        }
        with self._mutation_lock:
            self._concurrency_events.appendleft(entry)
        logger.warning(
            "Same-session concurrent mutation detected: tool=%s active_tools=%s escalated=%s pending_approval=%s timestamp=%.3f",
            name,
            ",".join(overlap_tools),
            escalated,
            pending_approval,
            now,
        )
        trace = getattr(self, "connection_trace", None) or getattr(self, "trace", None)
        if trace is not None and hasattr(trace, "record"):
            trace.record(
                f"{time.strftime('%H:%M:%S', time.localtime(now))} CONCURRENCY {name} "
                f"overlap={','.join(overlap_tools)} escalated={escalated}"
            )

    def concurrency_diagnostics(self) -> list[dict[str, Any]]:
        """Return recent redacted same-session concurrent mutation diagnostics."""
        with self._mutation_lock:
            return [dict(item) for item in self._concurrency_events]

    def _bound_project(self, session):
        project = session.get("project") if isinstance(session, dict) else None
        if isinstance(project, str) and project in self.projects.config["projects"]:
            return project
        return None

    async def call(self, cid, name, arguments):
        self.identity(cid)
        arguments = dict(arguments or {})
        session_id = arguments.pop("session_id", None)
        legacy_token = arguments.pop("session_token", None)
        session = self.store.check_chat_ticket(cid, session_id if session_id is not None else legacy_token)
        sess_ctx = current_session.set(session)
        try:
            with self.projects.snapshot(default_project=self._bound_project(session)):
                try:
                    return await self._snapshot_call(cid, name, arguments, session=session)
                except Exception as exc:
                    notes = self.store.claim_pending_notes(
                        self._session_cid(cid, session), name, session["token"] if session else None
                    )
                    if not notes:
                        raise
                    result = types.CallToolResult(isError=True, content=[types.TextContent(type="text", text=str(exc))])
                    return self.attach_notes(result, notes)
        finally:
            current_session.reset(sess_ctx)

    @staticmethod
    def attach_notes(result, notes, raw=None, *, progress_hint=None):
        extra = {}
        if notes:
            extra["_owner_messages"] = notes
        if progress_hint:
            extra["_progress_hint"] = progress_hint
        if not extra:
            return result
        if isinstance(result, dict):
            return {**result, **extra}
        # FastMCP serializes an untyped dict as a text block and omits structuredContent.
        if isinstance(raw, dict):
            data = dict(raw if result.structuredContent is None else result.structuredContent)
            data.update(extra)
            result.structuredContent = data
            result.content = [types.TextContent(type="text", text=json.dumps(data, ensure_ascii=False))]
        else:
            if result.structuredContent is not None:
                result.structuredContent.update(extra)
            result.content.append(types.TextContent(type="text", text=json.dumps(extra, ensure_ascii=False)))
        return result

    def _progress_key(self, cid, session):
        token = session["token"] if isinstance(session, dict) else None
        return (self._session_cid(cid, session), token)

    def _reset_progress_cadence(self, cid, session):
        key = self._progress_key(cid, session)
        now = time.monotonic()
        with self._progress_lock:
            self._progress_cadence[key] = {"calls": 0, "last_mark": now}

    def _record_progress_cadence(self, cid, session, name):
        if name in _PROGRESS_HINT_EXEMPT:
            return None
        # Only nudge progress HUD updates for Gemini Web browser-extension sessions;
        # desktop app / non-web clients do not render the progress card.
        if not session or not CHAT_PATH.fullmatch(str(session.get("path") or "")):
            return None
        key = self._progress_key(cid, session)
        now = time.monotonic()
        with self._progress_lock:
            state = self._progress_cadence.get(key)
            if state is None:
                state = {"calls": 0, "last_mark": now}
                self._progress_cadence[key] = state
            state["calls"] += 1
            calls = state["calls"]
            elapsed = now - state["last_mark"]
            should_hint = calls >= _PROGRESS_HINT_CALLS or (calls >= 2 and elapsed >= _PROGRESS_HINT_SECONDS)
            if should_hint:
                state["calls"] = 0
                state["last_mark"] = now
            if len(self._progress_cadence) > 256:
                oldest = sorted(self._progress_cadence.items(), key=lambda item: item[1]["last_mark"])[:128]
                for stale_key, _ in oldest:
                    self._progress_cadence.pop(stale_key, None)
        if not should_hint:
            return None
        return (
            f"You have run {calls} tool calls since the last progress update. "
            "If this is still a multi-step task, call `report_progress` in parallel with your next tool call "
            'with `summary` and `plan` ([{"item": "...", "status": "pending|in_progress|done|blocked"}]) '
            "to update the owner's live progress card and step checklist (skip if wrapping up)."
        )

    def owner_interruption(self, db, cid, tool, scope, session, *, deferred=False):
        if scope.permissions == ("read",):
            return None
        if "write" not in scope.permissions and tool.annotations and tool.annotations.readOnlyHint:
            return None
        now = time.time()
        note_cid = self._session_cid(cid, session)
        if not self.store.pending_steer(db, note_cid, now, session["token"] if session else None):
            return None
        data = {"interrupted_by_owner": True}
        # The approval worker has no MCP response. Leave notes queued for the next caller.
        if not deferred:
            data["_owner_messages"] = self.store.claim_notes(db, note_cid, tool.name, now, session["token"] if session else None)
        return types.CallToolResult(structuredContent=data, content=[
            types.TextContent(type="text", text=json.dumps(data, ensure_ascii=False))
        ])

    def _access_catalog(self, cid):
        allowed = drive_roots_allowed(self.store.directory)
        registered, disabled = [], []
        with self.store.read_tx() as db:
            for project, spec in self.projects.config["projects"].items():
                if self.store.policy(db, cid, project)[1].get("read", "deny") == "deny":
                    continue
                if not allowed and is_drive_root(spec["root"]):
                    disabled.append(project)
                else:
                    registered.append(project)
        return {"drive_roots_allowed": allowed, "registered_projects": registered, "disabled_projects": disabled}

    async def _snapshot_call(self, cid, name, arguments, *, session=None):
        lang = self.store.language()
        tool = self.mcp._tool_manager.get_tool(name)
        if not tool:
            raise ValueError(t("permission.unknown_tool", lang=lang))
        metadata = tool.fn_metadata
        a = metadata.arg_model.model_validate(metadata.pre_parse_json(arguments)).model_dump(
            mode="json", by_alias=True
        )
        if name == "approval_status":
            wait_seconds = resolve_approval_wait_seconds(self.approval_wait)
            await self._wait_for_approval(cid, a["id"], wait_seconds, session=session)
            result = self.status(cid, a["id"], session=session)
            return self.attach_notes(
                result,
                self.store.claim_pending_notes(self._session_cid(cid, session), name, session["token"] if session else None),
            )
        if name == "cancel_approval":
            row = self.store.decide(a["id"], "cancel", cid, session=session)
            result = {"id": row["id"], "status": row["status"]}
            return self.attach_notes(
                result,
                self.store.claim_pending_notes(self._session_cid(cid, session), name, session["token"] if session else None),
            )
        if name == "report_progress":
            if session and session["mode"] == "disabled":
                raise PermissionError(t("permission.session_disabled", lang=lang))
            project_name = self._bound_project(session) or self.projects.config.get("default")
            entry = self.store.record_progress(
                self._session_cid(cid, session),
                a["summary"],
                stage=a.get("stage", "explore"),
                step=a.get("step"),
                plan=a.get("plan"),
                need_attention=bool(a.get("need_attention", False)),
                session_token=session["token"] if session else None,
                project=project_name,
            )
            self._reset_progress_cadence(cid, session)
            return self.attach_notes(
                {"id": entry["id"], "ok": True},
                self.store.claim_pending_notes(self._session_cid(cid, session), name, session["token"] if session else None),
            )
        if name == "file_access_scope" and not a.get("project") and not a.get("worktree"):
            config = self.projects.config
            default = config["projects"].get(config["default"])
            if default and self.resolver.drive_root_disabled(default):
                # Never silently redirect relative writes to a different project.
                # Return discovery metadata only, without opening the volume.
                if session and session["mode"] == "disabled":
                    raise PermissionError(t("permission.session_disabled", lang=lang))
                return self.attach_notes(
                    {"project": None, "file_tools_relative_to": None, **self._access_catalog(cid)},
                    self.store.claim_pending_notes(self._session_cid(cid, session), name, session["token"] if session else None),
                )
        bound_project = self._bound_project(session)
        if bound_project and "project" in a and a["project"] is None:
            a["project"] = bound_project
        try:
            scope = self.resolver.resolve(cid, name, a)
        except (OSError, ValueError) as exc:
            with self.store.tx() as db:
                self.store.event(
                    db,
                    None,
                    cid,
                    a.get("project"),
                    name,
                    "denied",
                    t("permission.invalid_operation_scope", lang=lang),
                    str(exc)[:800],
                )
            raise
        mutation_key = None
        mutation_slot = None
        concurrent_tools = []
        escalated_from_allow = False
        concurrency_warning = None
        try:
            with self.store.tx() as db:
                revision, policy = self.store.policy(db, cid, scope.project)
                cur_sess = self.store.resolve_chat_session(db, cid, session["token"]) if session else None
                if session and cur_sess is None:
                    raise PermissionError(t("permission.session_expired", lang=lang))
                if session and cur_sess.get("project") != session.get("project"):
                    raise PermissionError(t("permission.session_changed_retry", lang=lang))
                session = cur_sess
                project_mode = scope.mode(policy)
                mode, session_deny_reason = self.effective_mode(
                    project_mode, scope, session["mode"] if session else None, lang=lang
                )
                if mode == "deny":
                    summary = session_deny_reason or self._activity_summary(name, a, scope, lang=lang)
                    self.store.event(db, None, cid, scope.project, name, "denied", summary)
                else:
                    mutation_key, mutation_slot, concurrent_tools, had_pending = self._enter_mutation_guard(
                        db, cid, name, scope, session
                    )
                    if concurrent_tools:
                        if mode == "allow":
                            mode = "ask"
                            escalated_from_allow = True
                        concurrency_warning = t("permission.concurrent_mutation_warning", lang=lang)
                        self._record_concurrency_diagnostic(
                            name,
                            concurrent_tools,
                            escalated=escalated_from_allow,
                            pending_approval=had_pending,
                        )
            if mode == "deny":
                raise PermissionError(session_deny_reason or t("permission.project_action_denied", lang=lang))
            if mode == "ask":
                if len(json.dumps(a)) > 4 * 1024 * 1024:
                    raise ValueError(t("permission.approval_too_large", lang=lang))
                allow_hints = policy.get("read") == "allow"
                signature, diff = await asyncio.to_thread(
                    preview, name, a, scope, lang=lang, allow_hints=allow_hints, projects=self.projects
                )
                with self.store.tx() as db:
                    if self.store.policy(db, cid, scope.project)[0] != revision:
                        raise PermissionError(t("permission.policy_changed_retry", lang=lang))
                    if session:
                        fresh_sess = self.store.resolve_chat_session(db, cid, session["token"])
                        if not fresh_sess or fresh_sess["revision"] != session["revision"]:
                            raise PermissionError(t("permission.session_changed_retry", lang=lang))
                    if interrupted := self.owner_interruption(db, cid, tool, scope, session):
                        return interrupted
                    snap_payload = {"signature": signature, "permissions": scope.permissions}
                    if session:
                        snap_payload["session"] = {"token": session["token"], "revision": session["revision"]}
                        if name == "run_command":
                            snap_payload["replyNotice"] = approval_notice(a["command"], lang=lang)
                    if concurrency_warning:
                        snap_payload["concurrencyWarning"] = concurrency_warning
                        snap_payload["concurrentTools"] = list(concurrent_tools)
                        if escalated_from_allow:
                            snap_payload["concurrentEscalation"] = True
                    base_impact = scope.localized_impact(lang=lang)
                    display_impact = (
                        f"{concurrency_warning} · {base_impact}"[:1800]
                        if concurrency_warning
                        else base_impact
                    )
                    aid = self.store.enqueue(
                        db,
                        self.instance,
                        cid,
                        scope.project,
                        name,
                        scope.targets,
                        scope.impact,
                        diff,
                        a,
                        snap_payload,
                        revision,
                        project_asks=project_mode == "ask",
                        display_impact=display_impact,
                        lang=lang,
                    )
                    notes = self.store.claim_notes(
                        db, self._session_cid(cid, session), name, time.time(), session["token"] if session else None
                    )
                wait_seconds = resolve_approval_wait_seconds(self.approval_wait)
                final_row = await self._wait_for_approval(cid, aid, wait_seconds, session=session)
                if final_row and final_row["status"] not in _ACTIVE_APPROVAL_STATES:
                    lang = self.store.language()
                    extra_notes = self.store.claim_pending_notes(
                        self._session_cid(cid, session), name, session["token"] if session else None
                    )
                    combined_notes = [*(notes or []), *(extra_notes or [])]
                    error_type = PermissionError
                    if final_row["result"]:
                        with self.store.read_tx() as db:
                            policy_match = self.store.policy(db, final_row["cid"], final_row["project"])[0] == final_row["revision"]
                        if policy_match:
                            original = types.CallToolResult.model_validate_json(final_row["result"])
                            return self.attach_notes(original, combined_notes)
                        err_msg = t("permission.project_permissions_changed", lang=lang)
                    elif final_row["status"] == "denied":
                        err_msg = t("permission.owner_denied", lang=lang)
                    elif final_row["status"] == "failed":
                        err_msg = t("permission.execution_failed", lang=lang)
                        error_type = RuntimeError
                    else:
                        status = t(f"activity.status.{final_row['status']}", lang=lang)
                        err_msg = t("permission.approval_closed", lang=lang, status=status)
                    if combined_notes:
                        err_result = types.CallToolResult(
                            isError=True, content=[types.TextContent(type="text", text=err_msg)]
                        )
                        return self.attach_notes(err_result, combined_notes)
                    raise error_type(err_msg)
                receipt = {"id": aid, "status": "pending", "next": self._text("permission.approval_next")}
                if concurrency_warning:
                    receipt["reason"] = concurrency_warning
                if notes:
                    receipt["_owner_messages"] = notes
                return types.CallToolResult(
                    content=[types.TextContent(type="text", text=json.dumps(receipt, ensure_ascii=False))],
                    structuredContent=receipt,
                )
            try:
                result = await self.execute(cid, name, a, scope, revision, session=session)
            except Exception as exc:
                with self.store.tx() as db:
                    self.store.event(db, None, cid, scope.project, name, "failed", str(exc)[:800])
                raise
            with self.store.tx() as db:
                state, log = self.describe(result)
                summary = self._activity_summary(name, a, scope, lang=self.store.language())
                self.store.event(db, None, cid, scope.project, name, state, summary, log)
            return result
        finally:
            self._leave_mutation_guard(mutation_key, mutation_slot)

    @staticmethod
    def describe(result):
        data = result.structuredContent or {}
        if data.get("interrupted_by_owner"):
            return "interrupted", None
        # Log task output on explicit status reads. Never persist bearer download URLs in the activity feed.
        state = data.get("state")
        if result.isError:
            status = "failed"
        elif state in ("running", "pending", "failed", "cancelled", "timed_out", "interrupted"):
            status = state
        else:
            status = (
                "failed"
                if data.get("exit_code") not in (None, 0) or data.get("timed_out")
                else "succeeded"
            )
        log = data.get("log_tail") or data.get("stderr") or data.get("stdout")
        if not log:
            log = data.get("result") if isinstance(data.get("result"), str) else None
        return status, log[-1600:] if isinstance(log, str) else None

    def bind_job(self, stop, state):
        call_id, approval_id, cid = executing_job.get()
        self.store.bind_local_job(self.instance, call_id, approval_id, cid)
        self.local_jobs[call_id] = (stop, state)

    async def monitor_jobs(self):
        while True:
            if self.local_jobs:
                try:
                    requested = self.store.requested_stops(self.instance)
                    for call_id, (stop, state) in list(self.local_jobs.items()):
                        if call_id in requested and state() == "running":
                            await stop()
                        status = state()
                        if status != "running" and call_id in self.background_jobs:
                            self.background_jobs.remove(call_id)
                            self.store.finish_tool_call(self.instance, call_id, status, background=True)
                            self.local_jobs.pop(call_id)
                except Exception:
                    logger.exception("Could not update local job state")
            await asyncio.sleep(.12)

    @staticmethod
    def _activity_summary(name, args, scope, *, lang=None):
        if name == "run_command":
            raw_cmd = str((args or {}).get("command") or "").strip()
            if raw_cmd:
                compact_cmd = " ".join(raw_cmd.split())
                if len(compact_cmd) > 600:
                    compact_cmd = compact_cmd[:597] + "…"
                cwd = str(scope.targets[0]).strip() if scope and getattr(scope, "targets", None) else ""
                if cwd:
                    return f"{compact_cmd} · {cwd}"[:2000]
                return compact_cmd[:2000]
        return scope.summary(lang=lang)

    @staticmethod
    def _call_summary(name, args, scope):
        if name == "run_command":
            cmd = str((args or {}).get("command") or "").strip().splitlines()
            if cmd:
                first = " ".join(cmd[0].split())
                if first:
                    return first[:96]
        if name in ("git_read", "git_exec"):
            sub = str((args or {}).get("action") or (args or {}).get("subcommand") or "").strip()
            extra = [str(x) for x in ((args or {}).get("args") or [])[:2] if isinstance(x, str) and x.strip()]
            text = " ".join([sub, *extra]).strip()
            if text:
                return text[:96]
        if name in ("search_files", "list_windows"):
            q = str((args or {}).get("query") or "").strip()
            if q:
                return q[:96]
        if name == "run_task":
            task = str((args or {}).get("task") or "").strip()
            if task:
                return task[:96]
        if scope and getattr(scope, "targets", None):
            target = str(scope.targets[0] or "").strip()
            if target:
                parts = [p for p in target.replace("\\", "/").split("/") if p]
                short = "/".join(parts[-2:]) if len(parts) > 2 else target
                return short[:96]
        return None

    async def execute(self, cid, name, args, scope, revision, signature=(), approval_id=None, session=None):
        token = path_bindings.set({})
        try:
            return await self._execute_bound(cid, name, args, scope, revision, signature, approval_id, session)
        finally:
            path_bindings.reset(token)

    async def _execute_bound(self, cid, name, args, scope, revision, signature, approval_id, session=None):
        tool = self.mcp._tool_manager.get_tool(name)
        current = self.resolver.resolve(cid, name, args)
        if current != scope:
            raise PermissionError(self._text("permission.operation_target_changed"))
        with self.store.tx() as db:
            rev, policy = self.store.policy(db, cid, scope.project)
            if rev != revision or scope.mode(policy) == "deny":
                raise PermissionError(self._text("permission.project_permissions_changed"))
            if session is not None:
                cur_sess = self.store.resolve_chat_session(db, cid, session["token"])
                if (
                    not cur_sess
                    or cur_sess["revision"] != session["revision"]
                    or self.effective_mode(scope.mode(policy), scope, cur_sess["mode"])[0] == "deny"
                ):
                    raise PermissionError(self._text("permission.session_changed_abort"))
                session = cur_sess
            if interrupted := self.owner_interruption(db, cid, tool, scope, session, deferred=approval_id is not None):
                return interrupted
            call_summary = self._call_summary(name, args, scope)
            call_id = self.store.start_tool_call(
                db, self.instance, scope.project, name, summary=call_summary,
                chat_path=session["path"] if session else None, cid=self._session_cid(cid, session),
            )

        token = executing_job.set((call_id, approval_id, cid))
        status = "failed"
        try:
            result = await self._invoke_tool(tool, cid, name, args, current, revision, signature, session=session,
                                             allow_read=policy.get("read") == "allow")
            status, _ = self.describe(result)
            if call_id in self.local_jobs:
                status = self.local_jobs[call_id][1]()
            return result
        except asyncio.CancelledError:
            status = "interrupted"
            raise
        finally:
            executing_job.reset(token)
            # A background job outlives the MCP response. Keep the same ID until exit.
            if status == "running" and call_id in self.local_jobs:
                self.background_jobs.add(call_id)
            else:
                self.local_jobs.pop(call_id, None)
                self.store.finish_tool_call(self.instance, call_id, status)

    def _attach_instructions(self, raw, name, scope, session):
        if not session or not scope.checkout or not isinstance(raw, dict):
            return
        if name not in PROJECT_TOOLS and name not in FILES and name != "git_read":
            return
        key = (session["token"], scope.project, scope.checkout)
        deliveries = self.instruction_deliveries
        if name == "file_access_scope":
            rules = raw.get("inline_instructions") or []
        else:
            spec = self.projects.config["projects"][scope.project]
            if callable(getattr(self.projects, "is_ssh", None)) and self.projects.is_ssh(scope.project):
                try:
                    rules = self.projects.ssh_instruction_data(spec)["inline_instructions"]
                except Exception:
                    rules = []
            else:
                rules = self.projects.instruction_data(Path(scope.checkout), spec, scope.instruction_exclusions)["inline_instructions"]
        digest = hashlib.sha256(
            json.dumps(rules, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        if name != "file_access_scope":
            if deliveries.get(key) == digest:
                return
            if rules:
                raw["project_instructions"] = rules
        if len(deliveries) >= 1024 and key not in deliveries:
            deliveries.pop(next(iter(deliveries)))
        deliveries[key] = digest

    async def _invoke_tool(self, tool, cid, name, args, scope, revision, signature, session=None, *, allow_read=False):
        stamps = {path: stamp for path, stamp, *_ in signature} if scope.window_identity is None else {}

        def validate_publish(path):
            if (
                not self.target_allowed(path, scope)
                or path.resolve() != path
                or (str(path) in stamps and file_stamp(path) != stamps[str(path)])
            ):
                raise PermissionError(self._text("permission.file_changed"))
            if cid not in self.auth.connections():
                raise PermissionError(self._text("permission.connection_revoked"))
            with self.store.read_tx() as db:
                if self.store.policy(db, cid, scope.project)[0] != revision:
                    raise PermissionError(self._text("permission.grant_changed"))
                if any(self.store.policy(db, cid, p)[0] != rev for p, rev in scope.additional_grants):
                    raise PermissionError(self._text("permission.grant_changed"))
                if session is not None:
                    cur_sess = self.store.resolve_chat_session(db, cid, session["token"])
                    if not cur_sess or cur_sess["revision"] != session["revision"]:
                        raise PermissionError(self._text("permission.session_changed_abort"))

        context = active_call.set((cid, scope, revision))
        sess_ctx = current_session.set(session)
        plugin_tool = self.plugins.tools.get(name)
        publishes = (
            not (callable(getattr(self.projects, "is_ssh", None)) and self.projects.is_ssh(scope.project))
            and (
                name in {"apply_patch", "write_file", "patch_project_files", "write_project_files"}
                or (plugin_tool and plugin_tool.protects_publish)
            )
        )
        publish_token = before_publish.set(validate_publish if publishes else None)
        binding = reply_session.set(session["token"] if name == "run_command" and session else None)
        exclusions = excluded_roots.set(scope.excluded_roots)
        try:
            raw = await tool.run(args)
        finally:
            excluded_roots.reset(exclusions)
            reply_session.reset(binding)
            before_publish.reset(publish_token)
            current_session.reset(sess_ctx)
            active_call.reset(context)
        if name == "file_access_scope":
            raw.update(self._access_catalog(cid))
            if not raw["drive_roots_allowed"] and is_drive_root(raw["file_tools_relative_to"]):
                raw["file_tools_relative_to"] = None
        if name == "run_task":
            self.remember_handle(raw["job_id"], "task", cid, scope, session=session)
        if plugin_tool and plugin_tool.on_result:
            sess_ctx2 = current_session.set(session)
            try:
                plugin_tool.on_result(self, cid, name, scope, raw)
            finally:
                current_session.reset(sess_ctx2)
        if (file_cards := getattr(self, "file_cards", None)) and not (
            callable(getattr(self.projects, "is_ssh", None)) and self.projects.is_ssh(scope.project)
        ):
            file_cards.publish(name, raw, session)
        if allow_read and executing_job.get()[1] is None:
            self._attach_instructions(raw, name, scope, session)
        converted = tool.fn_metadata.convert_result(raw)
        if isinstance(converted, types.CallToolResult):
            result = converted
        else:
            blocks, data = converted if isinstance(converted, tuple) else (converted, None)
            result = types.CallToolResult(content=blocks, structuredContent=data)
        if executing_job.get()[1] is None:
            return self.attach_notes(
                result,
                self.store.claim_pending_notes(self._session_cid(cid, session), name, session["token"] if session else None),
                raw,
                progress_hint=self._record_progress_cadence(cid, session, name),
            )
        return result

    def remember_handle(self, key, kind, cid, scope, *, session=None):
        sess = session if session is not None else current_session.get()
        sess_token = sess["token"] if isinstance(sess, dict) else None
        with self.store.tx() as db:
            db.execute(
                "INSERT INTO handles(id,kind,cid,project,permission,target,session_token) VALUES (?,?,?,?,?,?,?)",
                (key, kind, cid, scope.project, scope.permissions[0], scope.targets[0], sess_token),
            )

    async def _wait_for_approval(self, cid, aid, wait_seconds, *, session=None):
        """Poll SQLite briefly so quick local approvals finish within the same MCP round-trip."""
        if wait_seconds <= 0:
            return None
        deadline = time.monotonic() + wait_seconds
        while True:
            if cid not in self.auth.connections():
                raise PermissionError(self._text("permission.connection_expired"))
            self.store.expire_if_needed()
            with self.store.read_tx() as db:
                row = db.execute("SELECT * FROM approvals WHERE id=?", (aid,)).fetchone()
                if not row or not self.store.approval_accessible(db, row, cid, session=session):
                    return None
                if row["status"] not in _ACTIVE_APPROVAL_STATES:
                    return row
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return row
            await asyncio.sleep(min(0.2, remaining))

    def status(self, cid, aid, *, session=None):
        self.store.expire_if_needed()
        with self.store.read_tx() as db:
            row = db.execute("SELECT * FROM approvals WHERE id=?", (aid,)).fetchone()
            if not row or not self.store.approval_accessible(db, row, cid, session=session):
                raise Problem("not_found", self._text("approval.unknown_request"))
            reply = {"id": aid, "status": "running" if row["status"] == "approved" else row["status"]}
            if row["result"] and self.store.policy(db, row["cid"], row["project"])[0] == row["revision"]:
                original = types.CallToolResult.model_validate_json(row["result"])
                reply["result"] = original.structuredContent
                if original.structuredContent and original.structuredContent.get("interrupted_by_owner"):
                    reply["interrupted_by_owner"] = True
                receipt = types.TextContent(type="text", text=json.dumps(reply, ensure_ascii=False))
                return types.CallToolResult(
                    content=[receipt, *original.content], structuredContent=reply
                )
            return reply

    async def run_approved(self, row):
        session_project = None
        cur_sess = None
        try:
            snapshot = json.loads(row["snapshot"]) if row["snapshot"] else None
        except ValueError:
            snapshot = None
        if isinstance(snapshot, dict) and isinstance(snapshot.get("session"), dict):
            sess_token = snapshot["session"].get("token")
            if sess_token:
                with self.store.read_tx() as db:
                    cur_sess = self.store.resolve_chat_session(db, row["cid"], sess_token)
                session_project = self._bound_project(cur_sess)
        sess_ctx = current_session.set(cur_sess)
        try:
            with self.projects.snapshot(default_project=session_project):
                return await self._snapshot_run_approved(row)
        finally:
            current_session.reset(sess_ctx)

    async def _snapshot_run_approved(self, row):
        aid, cid, name = row["id"], row["cid"], row["action"]
        try:
            self.identity(cid)
            args = json.loads(row["args"])
            scope = self.resolver.resolve(cid, name, args)
            lang = self.store.language()
            signature, _ = await asyncio.to_thread(preview, name, args, scope, lang=lang, projects=self.projects)
            with self.store.tx() as db:
                self.store.expire(db)
                latest = db.execute("SELECT * FROM approvals WHERE id=?", (aid,)).fetchone()
                if latest["status"] != "approved":
                    return
                rev, policy = self.store.policy(db, cid, scope.project)
                snapshot = json.loads(latest["snapshot"])
                # Legacy rows stored only the file fingerprint and support single approval.
                expected_mode = "ask"
                sess_snap = None
                decision = None
                if isinstance(snapshot, dict):
                    decision = snapshot.get("decision")
                    if decision in ("allow_all", "allow_similar") or snapshot.get("concurrentEscalation"):
                        expected_mode = "allow"
                    expected_permissions = tuple(snapshot["permissions"])
                    expected_signature = snapshot["signature"]
                    sess_snap = snapshot.get("session")
                else:
                    expected_permissions = scope.permissions
                    expected_signature = snapshot
                cur_sess = None
                session_ok = True
                if isinstance(sess_snap, dict):
                    cur_sess = self.store.resolve_chat_session(db, cid, sess_snap.get("token"))
                    session_ok = bool(cur_sess and cur_sess["revision"] == sess_snap.get("revision"))
                proj_mode = scope.mode(policy)
                eff_mode, _ = self.effective_mode(proj_mode, scope, cur_sess["mode"] if cur_sess else None)
                mode_ok = (
                    (proj_mode == "allow" and eff_mode != "deny")
                    if decision in ("allow_all", "allow_similar")
                    else (eff_mode == expected_mode)
                )
                if (
                    scope.project != row["project"]
                    or scope.permissions != expected_permissions
                    or not session_ok
                    or not mode_ok
                    or rev != latest["revision"]
                    or scope.targets != json.loads(row["targets"])
                    or signature != expected_signature
                    or scope.impact != row["impact"]
                ):
                    self.store.finish(db, row, "stale", t("permission.approval_stale", lang=lang))
                    return
                db.execute("UPDATE approvals SET status='running' WHERE id=?", (aid,))
            self.identity(cid)
            result = await self.execute(cid, name, args, scope, rev, signature, aid, session=cur_sess)
        except Exception as exc:
            with self.store.tx() as db:
                state = db.execute("SELECT status FROM approvals WHERE id=?", (aid,)).fetchone()[0]
                if state in ("running", "approved"):
                    self.store.finish(
                        db, row, "failed" if state == "running" else "stale", str(exc)[:800]
                    )
            return
        state, log = self.describe(result)
        lang = self.store.language()
        summary = self._activity_summary(name, args, scope, lang=lang)
        state_label = t(f"activity.status.{state}", lang=lang)
        with self.store.tx() as db:
            status = state if state in ("failed", "interrupted") else "succeeded"
            self.store.finish(
                db, row, status, f"{summary} · {state_label}", result.model_dump_json(), log
            )

    async def worker(self):
        with self.store.tx() as db:
            for r in db.execute(
                "SELECT * FROM approvals WHERE instance=? AND status='running'", (self.instance,)
            ).fetchall():
                self.store.finish(db, r, "failed", self._text("permission.service_interrupted"))
        next_cleanup = next_sync = 0.0
        while True:
            try:
                now = time.monotonic()
                if now >= next_sync:
                    self.sync_links()
                    next_sync = now + 5
                with self.store.tx() as db:
                    self.store.expire(db)
                    if now >= next_cleanup:
                        cutoff = time.time() - 86400 * 7
                        db.execute(
                            "DELETE FROM approvals WHERE created<? AND status NOT IN ('approved','pending','running')",
                            (cutoff,),
                        )
                        db.execute("DELETE FROM activity WHERE created<?", (cutoff,))
                        next_cleanup = now + 3600
                    row = db.execute(
                        "SELECT * FROM approvals WHERE instance=? AND status='approved' ORDER BY created LIMIT 1",
                        (self.instance,),
                    ).fetchone()
                if row:
                    await self.run_approved(row)
                    continue
            except Exception:
                logger.exception("Local approval worker failed")
            await asyncio.sleep(0.3)

    def attach(self, app):
        if cancellation := getattr(self.mcp, "command_cancellation", None):
            cancellation.install(app, self.mcp.settings.streamable_http_path)
        original = app.router.lifespan_context

        @contextlib.asynccontextmanager
        async def lifespan(app):
            async with original(app) as state:
                monitor = asyncio.create_task(self.monitor_jobs())
                worker = asyncio.create_task(self.worker())
                try:
                    yield state
                finally:
                    monitor.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await monitor
                    worker.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await worker

        app.router.lifespan_context = lifespan
