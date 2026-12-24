import codecs
import contextvars
from contextlib import ExitStack, contextmanager
import json
import os
import subprocess
import shutil
import stat
from pathlib import Path

from .files import allow_new_unc, build_path_guard, excluded, git_exclusions
from .platform_files import (
    git_safe_directory_args,
    mapped_drive_unc_anchor,
    open_read,
    unc_anchor,
    validate_windows_path,
)
from .ssh_transport import (
    SshManager,
    is_ssh_spec,
    is_ssh_uri,
    normalize_remote_path,
    parse_ssh_uri,
    ssh_authority,
    ssh_uri,
)


def open_instruction(path):
    if os.name == "nt":
        return open_read(path)
    # Pin each directory so a concurrent rename cannot redirect a configured path.
    with ExitStack() as stack:
        parent = None
        for part in path.parts[:-1]:
            parent = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            stack.callback(os.close, parent)
        return os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)


def find_git() -> str | None:
    configured = os.environ.get("GEMINI_GIT_BIN")
    if configured:
        return shutil.which(configured)
    if os.name != "nt":
        for candidate in (Path.home() / "bin/git", Path("/usr/bin/git")):
            if candidate.is_file():
                return str(candidate)
    return shutil.which("git")


def require_git():
    binary = find_git()
    if binary is None:
        raise FileNotFoundError("Git is unavailable. Install Git or set GEMINI_GIT_BIN to its executable.")
    return binary


def git(checkout, *args):
    env = {"PATH": os.environ.get("PATH", os.defpath), "LC_ALL": "C", "GIT_OPTIONAL_LOCKS": "0",
           "GIT_TERMINAL_PROMPT": "0"}
    if os.name == "nt":
        from .windows_jobs import environment
        env = environment() | env
    kwargs = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}
    return subprocess.run(
        [
            require_git(), "--no-optional-locks", "-c", "core.fsmonitor=false",
            *git_safe_directory_args(checkout), "-C", str(checkout), *args,
        ],
        env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=12, **kwargs,
    ).stdout


def git_has_head(path):
    try:
        git(path, "rev-parse", "--verify", "HEAD")
    except subprocess.CalledProcessError:
        return False
    return True


def git_checkouts(main, guard):
    result = {}
    if not find_git():
        return result
    for record in git(main, "worktree", "list", "--porcelain", "-z").split(b"\x00\x00"):
        parts = record.split(b"\0")
        if not parts[0].startswith(b"worktree ") or any(p.startswith(b"prunable") for p in parts):
            continue
        try:
            path = guard(os.fsdecode(parts[0][9:]))
        except PermissionError:
            continue
        ref = next((os.fsdecode(p[7:]).removeprefix("refs/heads/") for p in parts if p.startswith(b"branch ")), "(detached)")
        result[path] = ref
    return result


class Projects:
    """The owner registers trusted checkouts and task commands outside the shared root."""
    def __init__(self, config, root, bridge, *, ssh_spawn_fn=None):
        self._snapshot = contextvars.ContextVar("project_registry_snapshot", default=None)
        self._config = json.loads(Path(config).read_text(encoding="utf-8"))
        self.bridge_dir = Path(bridge)
        self.ssh = SshManager(spawn_fn=ssh_spawn_fn)
        self.guard, self.protected = build_path_guard(
            root, bridge, allowed_unc_anchors=self._allowed_unc_anchors,
        )

    def _allowed_unc_anchors(self) -> set[str]:
        anchors = set()
        for spec in self.config.get("projects", {}).values():
            if is_ssh_spec(spec):
                continue
            root_val = spec.get("root")
            if not isinstance(root_val, str) or not root_val:
                continue
            anchor = unc_anchor(root_val)
            if anchor is not None:
                anchors.add(anchor.casefold())
            elif os.name == "nt":
                drive = Path(root_val).drive
                mapped = mapped_drive_unc_anchor(drive) if drive else None
                if mapped is not None:
                    anchors.add(mapped.casefold())
        return anchors

    def is_ssh(self, project=None) -> bool:
        name = project or self.config.get("default")
        spec = self.config.get("projects", {}).get(name) if name else None
        return is_ssh_spec(spec)

    def ssh_spec(self, project=None) -> tuple[str, dict] | None:
        name = project or self.config.get("default")
        if not name:
            return None
        spec = self.config.get("projects", {}).get(name)
        if is_ssh_spec(spec):
            return name, spec
        return None

    def resolve_ssh_target(self, value: str, *, project=None, allow_git: bool = False) -> tuple[str, dict, str, str] | None:
        """Resolve an SSH URI or relative/POSIX path against registered SSH projects.

        Returns (project_name, spec, remote_posix_path, canonical_ssh_uri) or None for local paths.
        """
        if not isinstance(value, str):
            return None
        entries = self.config.get("projects", {})
        if is_ssh_uri(value):
            parsed = parse_ssh_uri(value)
            if parsed is None:
                raise PermissionError("Invalid SSH workspace URI.")
            authority, rpath = parsed
            matches = []
            for name, spec in entries.items():
                if not is_ssh_spec(spec):
                    continue
                if ssh_authority(spec) != authority:
                    continue
                try:
                    norm = normalize_remote_path(spec["ssh"]["remote_root"], value, allow_git=allow_git)
                except PermissionError:
                    continue
                matches.append((len(spec["ssh"]["remote_root"]), name, spec, norm))
            if not matches:
                raise PermissionError("SSH path is outside registered workspaces.")
            matches.sort(key=lambda item: item[0], reverse=True)
            _, best_name, best_spec, norm = matches[0]
            return best_name, best_spec, norm, ssh_uri(best_spec, norm)

        if project is not None:
            spec = entries.get(project)
            if not is_ssh_spec(spec):
                return None
            norm = normalize_remote_path(spec["ssh"]["remote_root"], value, allow_git=allow_git)
            return project, spec, norm, ssh_uri(spec, norm)

        default_name = self.config.get("default")
        default_spec = entries.get(default_name) if default_name else None
        if is_ssh_spec(default_spec):
            # If caller passed a Windows drive path (e.g. C:\...) or UNC path, treat as local.
            if os.name == "nt" and (
                (len(value) >= 2 and value[1] == ":" and value[0].isalpha())
                or value.startswith(("\\\\", "//"))
            ):
                return None
            norm = normalize_remote_path(default_spec["ssh"]["remote_root"], value, allow_git=allow_git)
            return default_name, default_spec, norm, ssh_uri(default_spec, norm)
        return None

    def ssh_instruction_data(self, spec: dict) -> dict:
        return self.ssh.call(
            spec,
            "instructions",
            {
                "configured": spec.get("instructions", []),
                "auto_instructions": spec.get("auto_instructions", True),
                "limit": spec.get("instruction_max_bytes", 32 * 1024),
            },
            timeout=15.0,
            retry_on_disconnect=True,
        )

    @contextmanager
    def allow_unc_registration(self):
        token = allow_new_unc.set(True)
        try:
            yield
        finally:
            allow_new_unc.reset(token)

    @property
    def config(self):
        return self._snapshot.get() or self._config

    @config.setter
    def config(self, value):
        self._config = value

    @contextmanager
    def snapshot(self, *, default_project=None):
        cfg = self.config
        if default_project and default_project in cfg["projects"]:
            cfg = {**cfg, "default": default_project}
        token = self._snapshot.set(cfg)
        try:
            yield
        finally:
            self._snapshot.reset(token)

    def checkouts(self, main):
        return git_checkouts(main, self.guard)

    def select(self, project=None, worktree=None, *, checkouts=None):
        name = project or self.config["default"]
        spec = self.config["projects"].get(name)
        if not spec:
            raise ValueError(f"Unknown registered project {name!r}. Choose from {list(self.config['projects'])}.")
        main = self.guard(spec["root"])
        target = main if worktree is None else self.guard(worktree)
        if target != main:
            lookup = self.checkouts if checkouts is None else checkouts
            if target not in lookup(main):
                raise ValueError("Use the absolute path of an existing linked worktree of this project.")
        if not target.is_dir():
            raise FileNotFoundError(f"Checkout is not available: {target}")
        return name, spec, target

    def file_path(self, value):
        path = Path(value).expanduser()
        if not path.is_absolute():
            _, _, checkout = self.select()
            return self.path(checkout, path)
        return self.guard(str(path))

    def path(self, checkout, value):
        if os.name == "nt":
            validate_windows_path(value)
        rel = Path(value)
        if any(part.casefold() == ".git" for part in rel.parts):
            raise PermissionError("Git metadata is not a project document.")
        p = self.guard(str(checkout / rel))
        if not p.is_relative_to(checkout) or any(part.casefold() == ".git" for part in p.relative_to(checkout).parts):
            raise PermissionError("Path must stay in the selected checkout, outside .git.")
        return p

    def instruction_data(self, checkout, spec, exclusions=()):
        configured = spec.get("instructions", [])
        limit = spec.get("instruction_max_bytes", 32 * 1024)
        enabled = spec.get("auto_instructions", True) and type(limit) is int and limit > 0
        remaining = min(limit, 65536) if enabled else 0
        paths, inline = [], []
        for value in configured or ("AGENTS.md", "CLAUDE.md"):
            candidate = checkout / value
            if not candidate.is_relative_to(checkout) or ".." in candidate.parts:
                continue
            try:
                if excluded(candidate) or any(candidate.is_relative_to(root) for root in exclusions):
                    continue
                if self.path(checkout, candidate) != candidate:
                    continue
                if configured:
                    paths.append(str(candidate))
                if not remaining or not stat.S_ISREG(candidate.lstat().st_mode):
                    continue
                with os.fdopen(open_instruction(candidate), "rb") as stream:
                    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                        continue
                    data = stream.read(remaining + 1)
                truncated = len(data) > remaining
                content = codecs.getincrementaldecoder("utf-8-sig")().decode(data[:remaining], final=not truncated)
                if "\x00" in content:
                    continue
            except (OSError, ValueError, RuntimeError):
                continue
            inline.append({"path": str(candidate), "content": content, "truncated": truncated})
            remaining -= len(data[:remaining])
            if not configured:
                paths.append(str(candidate))
                break
        return {"instructions": paths, "inline_instructions": inline}

    def describe(self, project=None, worktree=None):
        ssh_match = self.ssh_spec(project)
        if ssh_match is not None:
            if worktree is not None:
                raise ValueError("Linked worktree override is not supported for SSH workspaces.")
            name, spec = ssh_match
            info = self.ssh.call(
                spec,
                "describe",
                {
                    "configured": spec.get("instructions", []),
                    "auto_instructions": spec.get("auto_instructions", True),
                    "limit": spec.get("instruction_max_bytes", 32 * 1024),
                },
                timeout=20.0,
                retry_on_disconnect=True,
            )
            checkout_uri = ssh_uri(spec)
            return {
                "project": name,
                "workspace_kind": "ssh",
                "ssh_host": spec["ssh"]["host"],
                "remote_root": spec["ssh"]["remote_root"],
                "remote_os": info.get("remote_os", "linux"),
                "remote_shell": info.get("remote_shell", "/bin/sh"),
                "registered_projects": list(self.config["projects"]),
                "checkout": checkout_uri,
                "default_checkout": spec["root"],
                "branch": info.get("branch"),
                "head": info.get("head"),
                "changes": info.get("changes", []),
                "change_count": info.get("change_count", 0),
                "worktrees": info.get("worktrees", []),
                "worktree_count": info.get("worktree_count", 0),
                "instructions": info.get("instructions", []),
                "inline_instructions": info.get("inline_instructions", []),
                "tasks": {k: {"timeout_seconds": v["timeout"]} for k, v in spec.get("tasks", {}).items()},
                "path_rule": (
                    "This is a remote SSH Linux workspace. Pass relative POSIX paths (or absolute remote paths "
                    "under remote_root) to file/edit/search/git tools, and use Linux POSIX shell commands in run_command."
                ),
            }
        name, spec, path = self.select(project, worktree)
        if (path / ".git").exists() and find_git():
            head = git(path, "rev-parse", "--short", "HEAD").decode().strip() if git_has_head(path) else None
            branch = git(path, "branch", "--show-current").decode().strip() or "(detached)"
            entries = git(path, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal",
                          "--", ".", *git_exclusions(path))
            changes = [os.fsdecode(entry) for entry in entries.split(b"\0") if entry]
            trees = self.checkouts(self.guard(spec["root"]))
        else:
            head, branch, changes, trees = None, None, [], {}
        return {"project": name, "registered_projects": list(self.config["projects"]),
                "checkout": str(path), "default_checkout": spec["root"], "branch": branch, "head": head,
                "changes": changes[:80], "change_count": len(changes),
                "worktrees": [{"path": str(p), "branch": b} for p, b in list(trees.items())[:64]],
                "worktree_count": len(trees),
                **self.instruction_data(path, spec),
                "tasks": {k: {"timeout_seconds": v["timeout"]} for k, v in spec["tasks"].items()},
                "path_rule": "read_lines/apply_patch use this checkout for relative paths. "
                             "Pass the same explicit worktree to each project tool; selection is not shared."}
