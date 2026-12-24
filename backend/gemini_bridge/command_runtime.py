"""Run owner-approved local development commands and track their process sessions."""
import asyncio
from collections import OrderedDict
import contextlib
from dataclasses import dataclass, field
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time
from typing import Annotated
import uuid

import anyio
from mcp.types import ToolAnnotations
from pydantic import BaseModel, Field

from .command_cancellation import CommandCancellation
from .command_policy import command_prefix
from .permission_scope import Scope
from .ssh_transport import is_ssh_uri, normalize_remote_path, parse_ssh_uri, ssh_uri

ACTIONS = {"run_command", "command_status", "stop_command"}
MAX_ACTIVE = 6
MAX_HISTORY = 48
LOG_LIMIT = 64_000
FOREGROUND_WAIT_CAP = 20.0
STATUS_WAIT_MAX = 35.0
WINDOWS_TERMINATE_TIMEOUT = 3.0
WINDOWS_DRAIN_TIMEOUT = 1.5


async def signal_tree(pid, sig):
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass
    if sys.platform.startswith("linux") and (pkill := shutil.which("pkill")):
        command = await asyncio.create_subprocess_exec(
            pkill, "-" + sig.name[3:], "-s", str(pid),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        await command.wait()


class CommandResult(BaseModel):
    job_id: str
    project: str
    cwd: str
    state: str
    exit_code: int | None
    stdout_tail: str
    stderr_tail: str
    elapsed_seconds: float


@dataclass
class Job:
    id: str
    cid: str
    project: str
    cwd: Path
    proc: asyncio.subprocess.Process
    started: float = field(default_factory=time.monotonic)
    stdout: bytearray = field(default_factory=bytearray)
    stderr: bytearray = field(default_factory=bytearray)
    stdout_total: int = 0
    stderr_total: int = 0
    stdout_sent: int = 0
    stderr_sent: int = 0
    done: asyncio.Event = field(default_factory=asyncio.Event)
    finished: float | None = None
    stop_reason: str | None = None
    windows_job: object | None = None

    def _slice_stream(self, buf: bytearray, total: int, sent: int, tail_bytes: int, incremental: bool) -> tuple[str, int]:
        if incremental:
            unread = max(0, total - sent)
            if unread == 0:
                return "", total
            take = min(unread, len(buf), tail_bytes)
            chunk = buf[-take:] if take else b""
            return chunk.decode("utf-8", "replace"), total
        chunk = buf[-tail_bytes:] if tail_bytes else b""
        return chunk.decode("utf-8", "replace"), total

    def result(self, tail_bytes=8000, *, incremental=False):
        state = "running"
        if self.done.is_set():
            state = self.stop_reason or ("succeeded" if self.proc.returncode == 0 else "failed")
        out_total = max(self.stdout_total, len(self.stdout))
        err_total = max(self.stderr_total, len(self.stderr))
        out, self.stdout_sent = self._slice_stream(self.stdout, out_total, self.stdout_sent, tail_bytes, incremental)
        err, self.stderr_sent = self._slice_stream(self.stderr, err_total, self.stderr_sent, tail_bytes, incremental)
        return CommandResult(
            job_id=self.id, project=self.project, cwd=str(self.cwd), state=state,
            exit_code=self.proc.returncode if self.done.is_set() else None,
            stdout_tail=out, stderr_tail=err,
            elapsed_seconds=round((self.finished or time.monotonic()) - self.started, 3),
        )

    def poll_result(self, tail_bytes=8000):
        return self.result(tail_bytes, incremental=True)


class CommandJobs:
    def __init__(self):
        self.jobs = OrderedDict()
        self.starting = 0
        self._watch_tasks = set()

    def lookup(self, job_id, cid):
        job = self.jobs.get(job_id)
        if job is None or job.cid != cid:
            raise PermissionError("Unknown command job for this connection.")
        return job

    async def run(self, command, cwd, cid, project, timeout, background, bind_job=None, prepare_command=None):
        active = self.starting + sum(not job.done.is_set() for job in self.jobs.values())
        if active >= MAX_ACTIVE:
            raise ValueError("Too many commands are running. Stop a job and retry.")
        await anyio.lowlevel.checkpoint_if_cancelled()
        self.starting += 1
        job = None
        try:
            try:
                env = {key: os.environ[key] for key in (
                    "HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
                ) if key in os.environ}
                reply_env = {}
                if prepare_command:
                    command, reply_env = prepare_command(cid, command)
                argv = ["/bin/sh", "-c", command]
                options = {"start_new_session": True}
                handle = None
                if os.name == "nt":
                    from . import windows_jobs
                    handle, argv = windows_jobs.powershell_job(command)
                    options = {
                        "creationflags": subprocess.CREATE_NEW_PROCESS_GROUP
                        | getattr(subprocess, "CREATE_NO_WINDOW", 0)
                    }
                    env = windows_jobs.environment()
                env.update(reply_env)
                # Register the spawned process even if cancellation arrives during startup.
                with anyio.CancelScope(shield=True):
                    try:
                        proc = await asyncio.create_subprocess_exec(
                            *argv, cwd=cwd, env=env, **options,
                            stdin=asyncio.subprocess.DEVNULL,
                            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                        )
                    except BaseException:
                        if handle is not None:
                            handle.close()
                        raise
                    job = Job(uuid.uuid4().hex, cid, project, cwd, proc, windows_job=handle)
                    self.jobs[job.id] = job
                    watch_task = asyncio.create_task(self.watch(job))
                    self._watch_tasks.add(watch_task)
                    watch_task.add_done_callback(self._watch_tasks.discard)
                    if bind_job:
                        try:
                            bind_job(lambda: self.stop(job, "interrupted"), lambda: job.result(1).state)
                        except Exception:
                            await self.stop(job)
                            raise
            finally:
                self.starting -= 1
            if not background:
                with anyio.move_on_after(timeout):
                    await job.done.wait()
            await anyio.lowlevel.checkpoint_if_cancelled()
            return job.result()
        except asyncio.CancelledError:
            if job is not None:
                with anyio.CancelScope(shield=True):
                    await self.stop(job)
            raise

    async def watch(self, job):
        async def capture(stream, buffer, attr):
            while chunk := await stream.read(8192):
                buffer.extend(chunk)
                setattr(job, attr, getattr(job, attr) + len(chunk))
                del buffer[:-LOG_LIMIT]

        drains = asyncio.gather(
            capture(job.proc.stdout, job.stdout, "stdout_total"),
            capture(job.proc.stderr, job.stderr, "stderr_total"),
        )
        try:
            while job.proc.returncode is None:
                await asyncio.sleep(.05)
            if job.windows_job is not None:
                job.windows_job.terminate()
                deadline = time.monotonic() + WINDOWS_TERMINATE_TIMEOUT
                while job.windows_job.has_pending_processes():
                    if time.monotonic() >= deadline:
                        raise TimeoutError("Timed out waiting for Windows command processes to exit.")
                    await asyncio.sleep(.03)
                try:
                    await asyncio.wait_for(drains, WINDOWS_DRAIN_TIMEOUT)
                except TimeoutError:
                    drains.cancel()
                    with contextlib.suppress(asyncio.CancelledError, Exception):
                        await drains
                return
            await signal_tree(job.proc.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(asyncio.shield(drains), .5)
            except TimeoutError:
                await signal_tree(job.proc.pid, signal.SIGKILL)
                try:
                    await asyncio.wait_for(drains, .5)
                except TimeoutError:
                    pass
            else:
                await signal_tree(job.proc.pid, signal.SIGKILL)
        except asyncio.CancelledError:
            if job.windows_job is not None:
                job.stop_reason = "failed"
            raise
        except Exception as exc:
            if job.windows_job is None:
                raise
            job.stop_reason = "failed"
            job.stderr.extend(str(exc).encode("utf-8", "replace"))
        finally:
            if not drains.done():
                drains.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await drains
            if job.windows_job is not None:
                job.windows_job.close()
            job.finished = time.monotonic()
            job.done.set()
            finished = [key for key, value in self.jobs.items() if value.done.is_set()]
            for key in finished[:-MAX_HISTORY]:
                self.jobs.pop(key, None)

    async def stop(self, job, reason="cancelled"):
        if not job.done.is_set():
            if job.proc.returncode is None and job.stop_reason is None:
                job.stop_reason = reason
            if job.windows_job is not None:
                if job.proc.returncode is None:
                    job.windows_job.terminate()
                    # The launched process may still be starting the shell.
                    if job.proc.returncode is None:
                        try:
                            job.proc.kill()
                        except ProcessLookupError:
                            pass
                await asyncio.wait_for(job.done.wait(), 5)
                return job.result()
            await signal_tree(job.proc.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(job.done.wait(), 1)
            except TimeoutError:
                await signal_tree(job.proc.pid, signal.SIGKILL)
                await asyncio.wait_for(job.done.wait(), 3)
        return job.result()

    async def shutdown(self):
        await asyncio.gather(*(self.stop(job) for job in list(self.jobs.values())
                               if not job.done.is_set()), return_exceptions=True)


def register_commands(ctx):
    jobs = CommandJobs()
    remote_jobs: dict[str, tuple[str, str, dict]] = {}
    mcp = ctx.mcp
    mcp.command_cancellation = CommandCancellation()

    def lookup_remote(job_id, cid):
        entry = remote_jobs.get(job_id)
        if entry is None or entry[0] != cid:
            return None
        return entry

    def resolve(resolver, cid, action, arguments):
        if action != "run_command":
            remote = lookup_remote(arguments["job_id"], cid)
            if remote is not None:
                return Scope(remote[1], (), [], f"{action} {arguments['job_id']}")
            job = jobs.lookup(arguments["job_id"], cid)
            return Scope(job.project, (), [], f"{action} {job.id}")
        command = arguments["command"]
        if not command.strip() or "\0" in command:
            raise ValueError("Provide a non-empty shell command without NUL characters.")
        ssh_match = resolver.projects.ssh_spec(arguments["project"]) if callable(getattr(resolver.projects, "ssh_spec", None)) else None
        if ssh_match is not None:
            if arguments["worktree"] is not None:
                raise ValueError("Linked worktree override is not supported for SSH workspaces.")
            project, spec = ssh_match
            rcwd = normalize_remote_path(spec["ssh"]["remote_root"], arguments["cwd"])
            st = resolver.projects.ssh.call(spec, "stat", {"path": rcwd}, timeout=15.0, retry_on_disconnect=True)
            if not st.get("exists") or st.get("kind") != "directory":
                raise PermissionError("Command working directory must belong to the registered SSH project.")
            target_uri = ssh_uri(spec, rcwd)
            return Scope(
                project,
                ("command",),
                [target_uri],
                f"{action} · {target_uri}"[:1800],
                command_prefix=command_prefix(command, posix=True),
                impact_key="approval.impact.run_command",
                impact_args={"cwd": target_uri},
            )
        _, _, checkout = resolver.select(arguments["project"], arguments["worktree"])
        cwd = resolver.projects.path(checkout, arguments["cwd"])
        if not cwd.is_dir():
            raise PermissionError("Command working directory must belong to the registered project.")
        project = resolver.owner(cwd)
        return Scope(project, ("command",), [str(cwd)], f"{action} · {cwd}"[:1800],
                     command_prefix=command_prefix(command), impact_key="approval.impact.run_command",
                     impact_args={"cwd": str(cwd)})

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=True))
    async def run_command(command: Annotated[str, Field(min_length=1, max_length=4000)],
                          cwd: str = ".",
                          timeout_seconds: Annotated[float, Field(
                              gt=0, le=1800,
                              description=(
                                  "Foreground wait in seconds (capped at 20s before handing off to "
                                  "command_status so MCP clients do not time out). Larger values are "
                                  "accepted for backwards compatibility and clamped to 20s."
                              ),
                          )] = FOREGROUND_WAIT_CAP,
                          background: bool = False, project: str | None = None,
                          worktree: str | None = None) -> CommandResult:
        """Run an owner-approved local shell command in a local project directory (在本机项目目录运行终端命令、测试或构建脚本，需本机确认). The working directory is project-scoped; commands use the local OS account. Use regular file and Git tools for those operations. Foreground wait is capped at 20 seconds because the Gemini MCP client aborts near 60-90s. Use background=true for dev servers or intentionally detached jobs; do not poll those until exit. For finite foreground jobs still running after handoff, call command_status(job_id, wait_seconds=35) until finished or redirected by the owner. Use stop_command to abort."""
        # The Gemini Web MCP client aborts a single request between 60 and 90 seconds
        # (a 90-second response was dropped client-side), so hand off early: return
        # job_id first, then let command_status short-polling carry the wait.
        timeout_seconds = min(timeout_seconds, FOREGROUND_WAIT_CAP)
        cid, scope, _ = ctx.current_call()
        if is_ssh_uri(scope.targets[0]):
            _, spec = ctx.projects.ssh_spec(scope.project)
            rcwd = normalize_remote_path(spec["ssh"]["remote_root"], scope.targets[0])
            res = await asyncio.to_thread(
                ctx.projects.ssh.call,
                spec,
                "cmd_start",
                {
                    "command": command,
                    "cwd": rcwd,
                    "project": scope.project,
                    "timeout_seconds": timeout_seconds,
                    "background": background,
                },
                timeout=timeout_seconds + 15.0,
            )
            remote_jobs[res["job_id"]] = (cid, scope.project, spec)
            if len(remote_jobs) > MAX_HISTORY * 2:
                remote_jobs.pop(next(iter(remote_jobs)))
            return CommandResult(**res)
        return await jobs.run(command, Path(scope.targets[0]), cid, scope.project, timeout_seconds, background,
                              bind_job=getattr(ctx.mcp.permissions, "bind_job", None),
                              prepare_command=getattr(ctx.mcp.permissions, "prepare_command", None))

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def command_status(job_id: str, tail_bytes: Annotated[int, Field(ge=1, le=LOG_LIMIT)] = 8000,
                             wait_seconds: Annotated[float, Field(ge=0, le=STATUS_WAIT_MAX)] = 0) -> CommandResult:
        """Read newly arrived stdout and stderr since the previous status call, plus state and exit code. wait_seconds (0-35) keeps this call open until the command finishes or the wait elapses; steering messages also end the wait without stopping the command. Repeat only for finite foreground jobs whose result is still needed."""
        cid, _, _ = ctx.current_call()
        remote = lookup_remote(job_id, cid)
        if remote is not None:
            _, _, spec = remote
            pending_steer = getattr(ctx.mcp.permissions, "pending_steer", None)
            deadline = time.monotonic() + wait_seconds
            while True:
                remaining = max(0.0, deadline - time.monotonic())
                step = min(remaining, 1.0) if wait_seconds else 0.0
                res = await asyncio.to_thread(
                    ctx.projects.ssh.call,
                    spec,
                    "cmd_status",
                    {"job_id": job_id, "tail_bytes": tail_bytes, "wait_seconds": step},
                    timeout=step + 15.0,
                    retry_on_disconnect=True,
                )
                if res.get("state") != "running" or not wait_seconds or time.monotonic() >= deadline:
                    return CommandResult(**res)
                if pending_steer and pending_steer(cid):
                    return CommandResult(**res)
        job = jobs.lookup(job_id, cid)
        if wait_seconds and not job.done.is_set():
            pending_steer = getattr(ctx.mcp.permissions, "pending_steer", None)
            with anyio.move_on_after(wait_seconds):
                while not job.done.is_set():
                    if pending_steer and pending_steer(cid):
                        break
                    with anyio.move_on_after(0.25):
                        await job.done.wait()
        return job.poll_result(tail_bytes)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    async def stop_command(job_id: str) -> CommandResult:
        """Stop your command's local process session and retain its last output."""
        cid, _, _ = ctx.current_call()
        remote = lookup_remote(job_id, cid)
        if remote is not None:
            _, _, spec = remote
            res = await asyncio.to_thread(
                ctx.projects.ssh.call,
                spec,
                "cmd_stop",
                {"job_id": job_id},
                timeout=15.0,
            )
            return CommandResult(**res)
        return await jobs.stop(jobs.lookup(job_id, cid))

    ctx.register_tools(ACTIONS, resolve)
    ctx.shutdown.append(jobs.shutdown)
