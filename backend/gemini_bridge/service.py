"""Authenticated MCP over loopback. Browser approval decisions use the native host."""
import asyncio
import contextlib
import hmac
import json
import logging
import sqlite3
import sys
from pathlib import Path
from urllib.parse import urlsplit

import uvicorn
from mcp.server.auth.settings import AuthSettings, ClientRegistrationOptions, RevocationOptions
from mcp.server.transport_security import TransportSecurityMiddleware, TransportSecuritySettings
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import PlainTextResponse

from .file_cards import FILE_CARD_INSTRUCTIONS, FileCards
from .workspace_admin import WorkspaceAdmin
from .settings import write_json
from .command_runtime import register_commands
from .connection_diagnostics import ConnectionTrace, TraceMiddleware
from .files import add_file_tools, make_download_handler, make_internal_media_handler, make_upload_handler
from .git_tools import add_git_tools
from .local_runtime import reap_dead_dirs
from .owner_auth import OwnerAuth, SCOPE, ensure_secret_url_token, secret_connection_id
from .permission_engine import Permissions, ProtectedMCP, secret_url_subject
from .plugins import PluginContext
from .power_tools import add_power_tools
from .project_edit import add_edit_tools
from .project_registry import Projects
from .project_tasks import add_task_tools
from .project_trash import add_trash
from .project_tree import add_search


_WINDOWS_SCREENSHOT_INSTRUCTIONS = (
    "Use list_windows to discover exact visible Windows window titles before calling window_screenshot. "
    "window_screenshot returns file metadata. To inspect the capture, use read_image if your client renders MCP image content, "
    "or create_download_url otherwise. "
    "Do not copy the file into the project. Do not infer image content from metadata. "
)


def server_instructions(platform: str | None = None) -> str:
    """按运行平台拼接全局 MCP 指令，仅在 Windows 下附带窗口截图说明。"""
    target_platform = sys.platform if platform is None else platform
    windows_hint = _WINDOWS_SCREENSHOT_INSTRUCTIONS if target_platform == "win32" else ""
    return (
        "Gemini Bridge connects this assistant to the user's local project directories, local source code, "
        "local files, local Git repositories, and owner-approved local commands on their computer "
        "(访问用户本机项目目录、本地代码、本地文件、本地 Git 仓库与本机项目命令). "
        "Whenever the user asks to inspect, read, search, edit, diff, build, test, or run commands against "
        "local code, local files, a local repository, or a local project folder "
        "(如提到「本地代码」「本机文件」「本地项目」「本地仓库」「看下电脑里的代码/项目」「跑本地测试/脚本」), "
        "ALWAYS prefer these Gemini Bridge MCP tools instead of a cloud sandbox or remote workspace. "
        "Start with `file_access_scope` to inspect the active local checkout, registered projects, Git status, "
        "instruction files, and available tasks. Review inline_instructions or project_instructions before editing. "
        "Read truncated instructions in full and call file_access_scope again after context compression. "
        "Use `search_files`, `list_directory`, `read_lines`, `read_project_files`, and `read_file` to read local code; "
        "use `read_image` and `read_video` for local images/videos (in Gemini web chat they stage real media to the "
        "Dynamic Island for native multimodal upload instead of JSON); "
        "prefer `apply_patch` for targeted edits or `write_file` to create/replace files; "
        "for multiple files, prefer `patch_project_files` or `write_project_files` to reduce tool calls (多文件改动优先批量处理); "
        "use `git_read` / `git_exec` for local Git repositories; and use `run_command` / `run_task` for local commands. "
        "When `file_access_scope` reports `workspace_kind=\"ssh\"`, all file, edit, search, Git, and command tools "
        "execute directly on the remote SSH Linux host — use POSIX paths and Linux shell commands. "
        "If a call returns `status=\"pending\"`, ask the user to confirm in the local Gemini Bridge approval card. "
        "After the user confirms, check `approval_status` with the returned request ID. "
        "For any multi-step task (2+ steps), proactively call `report_progress` (zero approval, in parallel with work tools) "
        'at the start of the task to publish the step checklist (`plan`: `[{"item": "...", "status": "pending|in_progress|done|blocked"}]`), '
        "then update it at phase transitions, key discoveries, before major edits, right after receiving `_owner_messages`, and when wrapping up: "
        "write `summary` as a natural conversational note directly addressing the owner (so they can follow your thoughts mid-turn); do not spam on every single read. "
        f"{windows_hint}"
        "Outside the Gemini web chat, when referencing, editing, or creating local files or directories, include their full local path "
        "in inline backticks (例如 `/path/to/file` 或 `D:\\path\\to\\file`) rather than `file://` links so the user can "
        "reveal them in their file manager with one click.\n\n"
        f"{FILE_CARD_INSTRUCTIONS}\n\n"
        "仅在执行用户当前任务需要时调用本机工具。不要为了等待用户插话、维持会话或监视状态而建立长时间等待，"
        "也不要周期性轮询工具。任务完成后停止调用；用户提出新需求时再继续工作。"
        "用户插话先保存在本机，等下一次正常调用工具时随结果返回。"
        "例外：仅当当前任务需要等待有限时长的前台命令完成，且 run_command 或审批结果为 state=running 时，"
        "连续调用 command_status(job_id, wait_seconds=35) 直到命令结束；收到用户转向时先处理新指令。"
        "对主动指定 background=true 的后台任务或常驻服务，不要轮询到退出。\n\n"
        "工具返回的顶级 `_owner_messages` 或末尾单独的同名消息块按 `from` 区分来源："
        "`owner` 是用户的补充或转向指令，请按最新指令调整后续动作；其他来源署名表示本机脚本或构建任务回执。"
        "若同时包含 `interrupted_by_owner: true`，本次调用已被用户叫停，请先响应新指令。"
        "仅用于访问本机项目文件、Git 与常规开发命令，不得通过本机命令或脚本主动调用、投递或联系其他自主 AI Agent。"
        "用户在本聊天提供「会话编号」（例如 GB-XXXX-XXXX-XXXX）后，每次工具调用均须原样填入 session_id 参数，包括审批查询。"
        "若提示缺少会话编号或凭证，请用户点「填入凭证」并发送后再重试。"
    )


SERVER_INSTRUCTIONS = server_instructions()


class _SecretUrlAuthMiddleware(BaseHTTPMiddleware):
    """在 secret-url 模式下以常量时间校验路径中的 256 位密钥并绑定连接上下文。"""

    def __init__(self, app, *, secret: str, connection_id: str, security: TransportSecuritySettings, confirm):
        super().__init__(app)
        self._security = TransportSecurityMiddleware(security)
        self._secret = secret
        self._connection_id = connection_id
        self._prefix = "/mcp/"
        self._confirm = confirm

    async def _observe_result(self, chunks):
        # HTTP 200 also carries JSON-RPC errors. Inspect only the first successful
        # JSON exchange and never retain/log tool payloads or consume SSE.
        body = bytearray()
        async for chunk in chunks:
            if body is not None:
                if len(body) + len(chunk) <= 1024 * 1024:
                    body.extend(chunk)
                else:
                    body = None
            yield chunk
        if not body or not self._confirm:
            return
        try:
            reply = json.loads(body)
        except (ValueError, RecursionError):
            return
        if (not isinstance(reply, dict) or reply.get("jsonrpc") != "2.0" or "id" not in reply
                or "error" in reply or not isinstance(reply.get("result"), dict) or reply["result"].get("isError")):
            return
        try:
            await asyncio.to_thread(self._confirm)
            self._confirm = None
        except sqlite3.Error:
            logging.getLogger(__name__).warning("Could not record private connection, retrying on next request")

    async def dispatch(self, request, call_next):
        path = request.url.path
        if path == "/mcp" or path == "/mcp/":
            return PlainTextResponse("Not found.", status_code=404, headers={"Cache-Control": "no-store"})
        if path.startswith(self._prefix):
            rest = path[len(self._prefix):]
            if rest.endswith("/"):
                rest = rest[:-1]
            if "/" in rest or not hmac.compare_digest(rest, self._secret):
                return PlainTextResponse("Not found.", status_code=404, headers={"Cache-Control": "no-store"})
            # Gemini probes the URL again after tool discovery. Keep SSE on the
            # MCP transport and enforce its Host/Origin checks for probes too.
            if request.method in ("GET", "HEAD"):
                accept = ",".join(request.headers.getlist("accept")).lower()
                if request.method == "HEAD" or "text/event-stream" not in accept:
                    error = await self._security.validate_request(request)
                    if error is not None:
                        return error
                    return PlainTextResponse("ready", headers={"Cache-Control": "no-store", "Vary": "Accept"})
            ctx_token = secret_url_subject.set(self._connection_id)
            try:
                response = await call_next(request)
                if (self._confirm and request.method == "POST" and response.status_code == 200
                        and response.headers.get("content-type", "").startswith("application/json")):
                    response.body_iterator = self._observe_result(response.body_iterator)
                return response
            finally:
                secret_url_subject.reset(ctx_token)
        return await call_next(request)


def build_app(
    state, port, origin, *, power=False, plugins=None, nonce, auth_mode="oauth", secret_token=None,
    approval_wait=None,
):
    if auth_mode not in ("oauth", "secret-url"):
        raise ValueError(f"Unsupported auth_mode: {auth_mode!r}")
    root = None if sys.platform == "win32" else Path("/")
    projects = Projects(state / "projects.json", root, state)
    secret_cid = None
    active_secret = None
    instructions = server_instructions()
    if auth_mode == "secret-url":
        active_secret = secret_token or ensure_secret_url_token(state)
        secret_cid = secret_connection_id(active_secret)
        auth = OwnerAuth(
            state / "owner.sqlite3",
            origin,
            "registered project permissions",
            extra_connections={secret_cid: f"Gemini 客户端 · {secret_cid[-8:]}"},
        )
        mcp = ProtectedMCP(
            "Gemini Bridge",
            instructions=instructions,
            stateless_http=True,
            json_response=True,
            streamable_http_path=f"/mcp/{active_secret}",
            transport_security=TransportSecuritySettings(
                allowed_hosts=[urlsplit(origin).netloc, f"127.0.0.1:{port}"],
                allowed_origins=[origin, "https://gemini.google.com"],
            ),
        )
    else:
        auth = OwnerAuth(state / "owner.sqlite3", origin, "registered project permissions")
        mcp = ProtectedMCP(
            "Gemini Bridge",
            instructions=instructions,
            stateless_http=True,
            json_response=True,
            auth_server_provider=auth,
            auth=AuthSettings(
                issuer_url=origin,
                resource_server_url=origin + "/mcp",
                client_registration_options=ClientRegistrationOptions(
                    enabled=True, valid_scopes=[SCOPE], default_scopes=[SCOPE],
                    client_secret_expiry_seconds=365 * 86400,
                ),
                revocation_options=RevocationOptions(enabled=True),
                required_scopes=[SCOPE],
                validate_token_resource=True,
            ),
            transport_security=TransportSecuritySettings(
                allowed_hosts=[urlsplit(origin).netloc, f"127.0.0.1:{port}"],
                allowed_origins=[origin, "https://gemini.google.com"],
            ),
        )
    add_file_tools(mcp, root, state, origin, auth.create_upload_ticket, auth.create_download_ticket, projects=projects)
    add_edit_tools(mcp, projects)
    add_search(mcp, projects)
    add_trash(mcp, projects)
    tasks = add_task_tools(mcp, projects, state)
    add_git_tools(mcp, root, state, projects)
    extensions = PluginContext(mcp, projects, state, auth)
    register_commands(extensions)
    if sys.platform == "win32":
        from .window_screenshot import register_window_screenshot

        register_window_screenshot(extensions)
    extensions.capabilities["command"] = True
    extensions.capabilities["sessionTickets"] = True
    extensions.capabilities["sessionModes"] = True
    extensions.capabilities["sessionProjects"] = True
    extensions.load(plugins)
    permissions = Permissions(
        mcp, projects, auth, state / "control.sqlite3", extensions, approval_wait=approval_wait, private_cid=secret_cid
    )
    permissions.file_cards = FileCards(permissions.store, origin)
    if power:
        if not sys.platform.startswith("linux"):
            raise ValueError("Power control requires Linux logind.")
        add_power_tools(mcp, grant=permissions.power_grant)
    if auth_mode == "oauth":
        mcp.custom_route("/owner/{ticket}", methods=["GET"])(auth.owner_page)
    mcp.custom_route("/upload/{ticket}", methods=["PUT", "POST"])(
        make_upload_handler(auth.consume_upload_ticket, get_path=projects.guard, authorize=permissions.verify_ticket)
    )
    mcp.custom_route("/download/{ticket}", methods=["GET"])(
        make_download_handler(auth.consume_download_ticket, authorize=permissions.verify_ticket)
    )
    mcp.custom_route("/internal/media/{media_id}", methods=["GET"])(
        make_internal_media_handler(permissions.store, origin)
    )

    @mcp.custom_route("/healthz", methods=["GET"])
    async def health(request):
        # The native host reads this nonce from state readable by the local owner only.
        check = request.headers.get("x-gemini-bridge-check") or ""
        if not hmac.compare_digest(check, nonce):
            return PlainTextResponse("ready\n", headers={"Cache-Control": "no-store"})
        return PlainTextResponse("ready\n", headers={
            "Cache-Control": "no-store", "X-Gemini-Bridge-Enforcement": "v1",
            "X-Gemini-Bridge-Catalog": origin,
        })

    app = mcp.streamable_http_app()
    if auth_mode == "secret-url" and active_secret and secret_cid:
        app.add_middleware(
            _SecretUrlAuthMiddleware, secret=active_secret, connection_id=secret_cid,
            security=mcp.settings.transport_security,
            confirm=lambda: permissions.store.confirm_private_link(origin, secret_cid),
        )
    permissions.attach(app)
    app.state.connection_trace = ConnectionTrace()
    app.add_middleware(TraceMiddleware, trace=app.state.connection_trace)
    original_lifespan = app.router.lifespan_context

    admin = WorkspaceAdmin(projects, permissions.store, origin, state / "projects.json", write_json,
                           file_cards=permissions.file_cards)

    async def cleanup():
        while True:
            for operation in (auth.purge_expired, permissions.store.purge_expired_media, *extensions.cleanup):
                try:
                    await asyncio.to_thread(operation)
                except (OSError, sqlite3.Error):
                    logging.getLogger(__name__).exception("Periodic cleanup failed")
            await asyncio.sleep(300)

    @contextlib.asynccontextmanager
    async def lifespan(app):
        async with original_lifespan(app) as value, admin.listen():
            cleanup_task = asyncio.create_task(cleanup())
            try:
                yield value
            finally:
                cleanup_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await cleanup_task
                for close in reversed(extensions.shutdown):
                    try:
                        await close()
                    except Exception:
                        logging.getLogger(__name__).exception("Plugin shutdown failed")
                await asyncio.to_thread(tasks.shutdown)
                await asyncio.to_thread(projects.ssh.close_all)

    app.router.lifespan_context = lifespan
    return app


class OriginApp:
    """One listener, with origin-bound OAuth, host checks and tickets switched together."""

    def __init__(self, build, origin, publish, failed):
        self.failed = failed
        self.build = build
        self.origin = origin
        self.publish = publish
        self.app = build(origin)
        self.pending = asyncio.Queue()
        self.available = asyncio.Event()
        self.idle = asyncio.Event()
        self.idle.set()
        self.active = 0

    @property
    def state(self):
        return self.app.state if self.app else None

    def switch(self, origin):
        self.loop.call_soon_threadsafe(self.pending.put_nowait, origin)

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            await self.lifespan(receive, send)
            return
        await self.available.wait()
        if self.app is None:
            await PlainTextResponse("Service unavailable", status_code=503)(scope, receive, send)
            return
        self.active += 1
        self.idle.clear()
        try:
            await self.app(scope, receive, send)
        finally:
            self.active -= 1
            if not self.active:
                self.idle.set()

    async def lifespan(self, receive, send):
        self.loop = asyncio.get_running_loop()
        await receive()
        started = False
        shutdown = asyncio.create_task(receive())
        try:
            while True:
                async with self.app.router.lifespan_context(self.app):
                    self.publish(self.origin)
                    self.available.set()
                    if not started:
                        await send({"type": "lifespan.startup.complete"})
                        started = True
                    change = asyncio.create_task(self.pending.get())
                    await asyncio.wait((change, shutdown), return_when=asyncio.FIRST_COMPLETED)
                    if shutdown.done():
                        change.cancel()
                        break
                    # Keep serving local requests while an existing tool drains.
                    while self.active:
                        await self.idle.wait()
                    self.available.clear()
                self.origin = change.result()
                self.app = self.build(self.origin)
            await send({"type": "lifespan.shutdown.complete"})
        except Exception:
            self.app = None
            self.available.set()
            self.failed()
            stage = "shutdown" if started else "startup"
            await send({"type": f"lifespan.{stage}.failed", "message": "MCP origin setup failed"})
            raise
        finally:
            shutdown.cancel()


def server(
    state, port, origin, *, power=False, plugins=None, nonce, auth_mode="oauth", secret_token=None,
    approval_wait=None, on_origin=None,
):
    reap_dead_dirs(state / ".runs")

    def build(url):
        return build_app(
            state, port, url, power=power, plugins=plugins, nonce=nonce,
            auth_mode=auth_mode, secret_token=secret_token, approval_wait=approval_wait,
        )

    def failed():
        http.should_exit = True

    app = OriginApp(build, origin, on_origin, failed) if on_origin else build(origin)
    http = uvicorn.Server(uvicorn.Config(
        app, host="127.0.0.1", port=port, access_log=False,
        proxy_headers=False, timeout_graceful_shutdown=3,
    ))
    return http
