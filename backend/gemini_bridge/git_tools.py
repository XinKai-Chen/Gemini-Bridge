import asyncio
import os
import subprocess
from pathlib import Path
from typing import Annotated, Literal

from mcp.types import ToolAnnotations
from pydantic import Field

from .files import build_path_guard, git_exclusions
from .platform_files import git_safe_directory_args
from .project_registry import require_git


MAX_GIT_OUTPUT_CHARS = 32000

_READ_SUBCOMMANDS = {
    "status": ["status"],
    "log": ["log"],
    "diff": ["diff"],
    "show": ["show"],
    "rev-parse": ["rev-parse"],
    "ls-files": ["ls-files"],
    "grep": ["grep"],
    "blame": ["blame"],
    "branches": ["branch", "-a", "-vv"],
    "remotes": ["remote", "-v"],
    "tags": ["tag", "--list"],
    "stash_list": ["stash", "list"],
}

_EXEC_SUBCOMMANDS = {
    "add",
    "branch",
    "checkout",
    "cherry-pick",
    "commit",
    "fetch",
    "init",
    "merge",
    "pull",
    "push",
    "rebase",
    "reset",
    "restore",
    "rm",
    "switch",
    "tag",
}

_BLOCKED_FLAG_PREFIXES = (
    "-c",
    "--config",
    "--config-env",
    "--exec-path",
    "--git-dir",
    "--work-tree",
    "--namespace",
    "--super-prefix",
    "--template",
    "--upload-pack",
    "--receive-pack",
    "--exec",
    "--ext-diff",
    "--textconv",
    "--gui",
    "-C",
)


_GIT_ENV_ALLOWLIST = (
    "HOME",
    "PATH",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TMPDIR",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "GPG_TTY",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
)


def _build_git_env() -> dict[str, str]:
    if os.name == "nt":
        from .windows_jobs import environment
        env = environment()
        for key in _GIT_ENV_ALLOWLIST:
            if key in os.environ and key not in env:
                env[key] = os.environ[key]
    else:
        env = {key: os.environ[key] for key in _GIT_ENV_ALLOWLIST if key in os.environ}
    extra_bins = [str(Path.home() / "bin"), str(Path.home() / ".local/bin")]
    path_parts = [p for p in env.get("PATH", "").split(os.pathsep) if p]
    for b in reversed(extra_bins):
        if b not in path_parts:
            path_parts.insert(0, b)
    env["PATH"] = os.pathsep.join(path_parts)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env.setdefault("LC_ALL", "C.UTF-8")
    return env


def _validate_args(args: list[str], blocked: tuple[Path, ...], *, subcommand: str | None = None) -> None:
    after_double_dash = False
    skip_flag_check = False
    for arg in args:
        is_message_value = False
        if skip_flag_check:
            skip_flag_check = False
            is_message_value = True
        elif after_double_dash:
            pass
        elif arg == "--":
            after_double_dash = True
        else:
            if any(
                arg == p or arg.startswith(p + "=") or (len(p) == 2 and arg.startswith(p))
                for p in _BLOCKED_FLAG_PREFIXES
            ):
                raise ValueError(f"Disallowed git flag for security reasons: {arg}")
            if subcommand in (None, "commit", "tag", "merge") and arg in ("-m", "--message"):
                skip_flag_check = True
        low = arg.lower()
        if not after_double_dash and not is_message_value and "file://" in low:
            raise ValueError("file:// remotes are not allowed.")
        for b in blocked:
            if str(b) in arg:
                raise PermissionError(f"Argument references a protected path: {arg}")


def _truncate(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n...(truncated {len(text) - limit} chars)..."


def _run_git_sync(
    git_bin: str,
    repo_dir: Path,
    cmd_args: list[str],
    timeout_seconds: float,
    output_limit: int,
) -> dict:
    command = [git_bin, *git_safe_directory_args(repo_dir), "-C", str(repo_dir), *cmd_args]
    # Keep implicit exclusions out of the user-visible command (folder names
    # can themselves be private). These commands support Git pathspecs.
    if cmd_args[0] in {"status", "log", "diff", "show", "ls-files", "grep", "add", "restore", "rm"}:
        exclusions = git_exclusions(repo_dir)
        if exclusions:
            if "--" not in cmd_args:
                command.append("--")
            command.extend(exclusions)
    try:
        extra = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}
        proc = subprocess.run(
            command,
            cwd=str(repo_dir),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout_seconds,
            env=_build_git_env(),
            **extra,
        )
        return {
            "repo_path": str(repo_dir),
            "command": ["git", *cmd_args],
            "exit_code": proc.returncode,
            "timed_out": False,
            "stdout": _truncate(proc.stdout, output_limit),
            "stderr": _truncate(proc.stderr, output_limit),
        }
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", errors="replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        err = exc.stderr.decode("utf-8", errors="replace") if isinstance(exc.stderr, bytes) else (exc.stderr or "")
        return {
            "repo_path": str(repo_dir),
            "command": ["git", *cmd_args],
            "exit_code": None,
            "timed_out": True,
            "stdout": _truncate(out, output_limit),
            "stderr": _truncate(err, output_limit),
        }


def add_git_tools(mcp, root: Path, bridge_dir: Path, projects) -> None:
    """Register safe read-only and user-approved mutating Git tools."""
    _, blocked = build_path_guard(root, bridge_dir)
    read_only = ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False)
    mutating = ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=True)

    @mcp.tool(annotations=read_only)
    async def git_read(
        repo_path: str,
        action: Literal[
            "status",
            "log",
            "diff",
            "show",
            "rev-parse",
            "ls-files",
            "grep",
            "blame",
            "branches",
            "remotes",
            "tags",
            "stash_list",
        ] = "status",
        args: list[str] = [],
        timeout_seconds: Annotated[float, Field(ge=1.0, le=60.0)] = 15.0,
        max_output_chars: Annotated[int, Field(ge=500, le=MAX_GIT_OUTPUT_CHARS)] = 16000,
    ) -> dict:
        """Run read-only Git inspection commands on a local repository (查看本机 Git 仓库状态、提交日志、diff、分支、blame 等: status, log, diff, show, branches, remotes, etc.). Relative repo_path starts in the default project checkout. Supports refs, rev ranges (a..b, a...b), safe flags (--stat, --oneline, --cached, -n), and explicit paths after --."""
        _validate_args(args, blocked, subcommand=action)
        base_args = list(_READ_SUBCOMMANDS[action])
        # Keep branches/remotes/tags/stash_list strictly read-only by ignoring extra mutating flags unless simple refs/format
        if action in ("branches", "remotes", "tags", "stash_list") and args:
            raise ValueError(f"Action {action!r} does not accept extra args.")
        ssh_target = projects.resolve_ssh_target(repo_path)
        if ssh_target is not None:
            _, spec, rpath, _ = ssh_target
            return await asyncio.to_thread(
                projects.ssh.call,
                spec,
                "git_run",
                {
                    "repo_path": rpath,
                    "cmd_args": [*base_args, *args],
                    "timeout_seconds": timeout_seconds,
                    "output_limit": max_output_chars,
                },
                timeout=timeout_seconds + 10.0,
                retry_on_disconnect=True,
            )
        repo_dir = projects.file_path(repo_path)
        if not repo_dir.is_dir():
            raise FileNotFoundError(f"Repository directory does not exist: {repo_dir}")
        git_bin = require_git()
        return await asyncio.to_thread(
            _run_git_sync, git_bin, repo_dir, [*base_args, *args], timeout_seconds, max_output_chars
        )

    @mcp.tool(annotations=mutating)
    async def git_exec(
        repo_path: str,
        subcommand: Literal[
            "add",
            "branch",
            "checkout",
            "cherry-pick",
            "commit",
            "fetch",
            "init",
            "merge",
            "pull",
            "push",
            "rebase",
            "reset",
            "restore",
            "rm",
            "switch",
            "tag",
        ],
        args: list[str] = [],
        timeout_seconds: Annotated[float, Field(ge=1.0, le=180.0)] = 60.0,
        max_output_chars: Annotated[int, Field(ge=500, le=MAX_GIT_OUTPUT_CHARS)] = 16000,
    ) -> dict:
        """Run a state-changing or network Git command on a local repository (对本机 Git 仓库执行提交、切换分支、拉取、推送等操作: fetch, pull, push, switch, checkout, commit, merge, etc.). Relative repo_path starts in the default project checkout. Never passes through a shell. Allowed scoped forms: add/restore with explicit paths (or -- <paths>), rm -- <paths>, commit -m <msg>, push [-u|--delete] [remote] [branch], fetch/pull [remote] [branch], checkout [-b] <ref> [start], switch [--create] <ref> [start], branch/tag [-d|-D] <ref>, merge/rebase/cherry-pick/reset <ref>."""
        if subcommand not in _EXEC_SUBCOMMANDS:
            raise ValueError(f"Unsupported git subcommand: {subcommand}")
        _validate_args(args, blocked, subcommand=subcommand)
        ssh_target = projects.resolve_ssh_target(repo_path)
        if ssh_target is not None:
            _, spec, rpath, _ = ssh_target
            return await asyncio.to_thread(
                projects.ssh.call,
                spec,
                "git_run",
                {
                    "repo_path": rpath,
                    "cmd_args": [subcommand, *args],
                    "timeout_seconds": timeout_seconds,
                    "output_limit": max_output_chars,
                },
                timeout=timeout_seconds + 10.0,
            )
        repo_dir = projects.file_path(repo_path)
        if not repo_dir.is_dir():
            raise FileNotFoundError(f"Repository directory does not exist: {repo_dir}")
        git_bin = require_git()
        return await asyncio.to_thread(
            _run_git_sync, git_bin, repo_dir, [subcommand, *args], timeout_seconds, max_output_chars
        )
