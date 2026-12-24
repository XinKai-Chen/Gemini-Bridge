"""Resolve validated MCP arguments against the owner's registry before touching tool data."""

import contextvars
import hashlib
import json
import os
import re
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path

from .i18n import t
from .project_edit import Edit, PatchFile, batch_paths, batch_write_data, make_edit, plan_patches, read_text, unified
from .project_registry import git
from .settings import drive_roots_allowed, is_drive_root
from .ssh_transport import is_ssh_spec, is_ssh_uri, normalize_remote_path, parse_ssh_uri, ssh_uri

current_session = contextvars.ContextVar("bridge_current_session", default=None)

BATCH_EDIT_TOOLS = {"patch_project_files", "write_project_files"}
PROJECT_TOOLS = {
    "file_access_scope",
    "read_lines",
    "read_project_files",
    "apply_patch",
    "search_files",
    "inspect_audio",
    "delete_file",
    "run_task",
} | BATCH_EDIT_TOOLS
FILES = {
    "list_directory": "read",
    "read_file": "read",
    "read_image": "read",
    "read_video": "read",
    "write_file": "write",
    "create_directory": "write",
    "create_upload_url": "write",
    "create_download_url": "read",
    "create_download_urls": "read",
}
POWER = {"shutdown_pc", "suspend_pc", "power_status", "cancel_power_request"}
# This text predates i18n and is part of the persisted approval recheck.
# Keep it fixed; editable display text lives in the locale catalog.
_LEGACY_IMPACT_DETAILS = {
    "patch_project_files": "批量修改 {count} 个文件",
    "write_project_files": "批量写入 {count} 个文件",
    "create_upload_url": "签发一次上传链接；允许覆盖={overwrite}，内容由上传方提供。",
    "create_download_url": "签发一次下载链接。",
    "create_download_urls": "为每个目标签发一次下载链接。",
    "write_file": "写入 {count} 个{encoding}字符，允许覆盖={overwrite}。",
    "shutdown_pc": "将在 60 秒倒计时结束时关闭整台电脑。",
    "suspend_pc": "将在 60 秒倒计时结束时挂起整台电脑。",
    "cancel_power_request": "取消本连接的电源倒计时。",
    "power_status": "查看本连接的电源请求和整机可用状态。",
}


@dataclass
class Scope:
    project: str
    permissions: tuple
    targets: list
    impact: str
    command_prefix: str | None = None
    window_identity: tuple[int, int, int, str] | None = None
    impact_key: str | None = field(default=None, compare=False)
    impact_args: dict = field(default_factory=dict, compare=False)
    excluded_roots: tuple = ()
    additional_grants: tuple = ()
    checkout: str | None = field(default=None, compare=False)
    instruction_exclusions: tuple = field(default=(), compare=False)

    def localized_impact(self, *, lang=None, directory=None):
        if self.impact_key is None:
            return self.impact
        args = self.impact_args
        if "overwrite" in args:
            key = "approval.impact.yes" if args["overwrite"] else "approval.impact.no"
            args = dict(args, overwrite=t(key, lang=lang, directory=directory))
        return t(self.impact_key, lang=lang, directory=directory, **args)[:1800]

    def summary(self, *, lang=None, directory=None):
        paths = ", ".join(self.targets)
        impact = self.localized_impact(lang=lang, directory=directory)
        return (f"{impact} · {paths}" if paths else impact)[:2000]

    def mode(self, policy):
        modes = [
            policy.get("tasks", {}).get(p[5:], "deny")
            if p.startswith("task:")
            else policy.get("plugins", {}).get(p[7:], "deny")
            if p.startswith("plugin:")
            else policy.get(p, "deny")
            for p in self.permissions
        ]
        if "command" in self.permissions:
            command_mode = policy.get("command", "ask")
            if (command_mode == "ask" and self.command_prefix is not None
                and self.command_prefix in policy.get("commandAllowPrefixes", [])):
                command_mode = "allow"
            modes[self.permissions.index("command")] = command_mode
        return "deny" if "deny" in modes else "ask" if "ask" in modes else "allow"


def file_stamp(path):
    try:
        s = path.stat()
    except (FileNotFoundError, NotADirectoryError):
        return None
    if os.name == "nt":
        # Match project_trash.signature: exclude st_ctime_ns on Windows to avoid NTFS metadata drift.
        return [s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns]
    return [s.st_dev, s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns]


def tree_stamp(folder, excluded=()):
    h = hashlib.sha256()

    def fail(exc):
        raise exc

    for base, dirs, names in os.walk(folder, onerror=fail):
        if excluded:
            dirs[:] = [d for d in dirs if Path(base) / d not in excluded]
        if os.name == "nt":
            dirs[:] = [d for d in dirs if not (Path(base) / d).lstat().st_file_attributes & 0x400]
        dirs.sort()
        for name in sorted(dirs + names):
            p = Path(base) / name
            s = p.lstat()
            h.update(os.fsencode(p))
            fields = (
                (s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns)
                if os.name == "nt"
                else (s.st_ino, s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
            )
            h.update(str(fields).encode())
    return h.hexdigest()


def batch_edit_diff(action, args, paths, signature, *, lang=None, allow_hints=False):
    names = [item["path"] for item in args["files"]]
    parts = [t("approval.diff.file_list", lang=lang, names=", ".join(names)) + "\n"]
    if action == "patch_project_files":
        files = [PatchFile(**item) for item in args["files"]]
        for plan, name in zip(plan_patches(paths, files, args["dry_run"], include_hints=allow_hints), names):
            parts.append(unified(plan.before, plan.after, name))
    else:
        for path, item, (_, stamp) in zip(paths, args["files"], signature):
            try:
                batch_write_data(item["content"])
                if stamp is not None and not item["overwrite"]:
                    raise ValueError(t("approval.diff.overwrite_required", lang=lang))
                before = read_text(path)[1] if stamp is not None else ""
                parts.append(unified(before, item["content"], item["path"]))
            except (OSError, ValueError) as exc:
                parts.append(f"{item['path']}: {exc}\n")
    diff = "".join(parts)
    marker = "\n" + t("approval.diff.truncated", lang=lang)
    return diff if len(diff) <= 4800 else diff[:4800 - len(marker)] + marker


def preview(action, args, scope, *, lang=None, allow_hints=False, projects=None):
    if scope.window_identity is not None:
        return list(scope.window_identity), None
    if projects is not None and callable(getattr(projects, "is_ssh", None)) and projects.is_ssh(scope.project):
        _, spec = projects.ssh_spec(scope.project)
        rroot = spec["ssh"]["remote_root"]
        remote_paths = [normalize_remote_path(rroot, p, allow_git=(action in ("git_read", "git_exec"))) for p in scope.targets]
        if action in {"apply_patch", "write_file", "patch_project_files", "write_project_files"}:
            res = projects.ssh.call(
                spec,
                "preview",
                {"action": action, "args": args, "paths": remote_paths},
                timeout=20.0,
                retry_on_disconnect=True,
            )
            sig = [[ssh_uri(spec, item[0]), item[1]] for item in res.get("signature", [])]
            return sig, res.get("diff")
        sig = []
        for target_uri, rpath in zip(scope.targets, remote_paths):
            if action in {"run_command", "file_access_scope", "list_directory", "search_files"}:
                sig.append([target_uri, None])
            else:
                st = projects.ssh.call(spec, "stat", {"path": rpath}, timeout=15.0, retry_on_disconnect=True)
                sig.append([target_uri, st.get("stamp")])
        return sig, None
    paths = [Path(p) for p in scope.targets]
    signature = [[str(p), file_stamp(p)] for p in paths]
    if action in BATCH_EDIT_TOOLS:
        return signature, batch_edit_diff(action, args, paths, signature, lang=lang, allow_hints=allow_hints)
    for p, entry in zip(paths, signature):
        # A read approval at a volume root must not walk the entire disk just
        # to build a preview. The project and its policy are rechecked on use.
        if is_drive_root(p) and action in {"file_access_scope", "list_directory", "search_files"}:
            continue
        if p.is_dir() and action not in POWER and action != "run_command":
            entry.append(tree_stamp(p, scope.excluded_roots))
            if action.startswith("git_") and (p / ".git").is_file():
                for key in ("HEAD", "index", "config", "packed-refs", "refs"):
                    meta = Path(
                        os.fsdecode(
                            git(p, "rev-parse", "--path-format=absolute", "--git-path", key)
                        ).strip()
                    )
                    entry.append(tree_stamp(meta) if meta.is_dir() else file_stamp(meta))
    diff = None
    if action == "apply_patch":
        sha, before = read_text(paths[0])
        if sha != args["expected_sha256"]:
            if allow_hints:
                raise ValueError(t("approval.diff.stale_sha_current", lang=lang, sha256=sha))
            raise ValueError(t("approval.diff.stale_sha", lang=lang))
        diff = unified(
            before,
            make_edit(before, [Edit(**e) for e in args["edits"]], include_hints=allow_hints),
            str(paths[0]),
        )
    elif action == "write_file" and args["encoding"] == "utf8":
        if len(args["content"]) <= 96000 and (
            not paths[0].exists() or (paths[0].is_file() and paths[0].stat().st_size <= 96000)
        ):
            try:
                before = read_text(paths[0])[1] if paths[0].exists() else ""
                diff = unified(before, args["content"], str(paths[0]))
            except (UnicodeError, ValueError):
                pass
    if diff and len(diff) > 1800:
        marker = "\n" + t("approval.diff.truncated", lang=lang)
        diff = diff[:1800 - len(marker)] + marker
    return signature, diff


def scoped_git(a, checkout, projects, *, directory=None, ssh_spec=None):
    args = a["args"]
    paths = [ssh_uri(ssh_spec, checkout) if ssh_spec is not None else checkout]
    flags, names = args, []
    if "--" in args:
        split = args.index("--")
        flags, names = args[:split], args[split + 1 :]
        for name in names:
            if not name or name[0] == ":" or any(c in name for c in "*?[") or ".." in Path(name).parts:
                raise ValueError(t("approval.scope.explicit_git_paths", directory=directory))
            if ssh_spec is not None:
                norm = normalize_remote_path(ssh_spec["ssh"]["remote_root"], f"{checkout}/{name}")
                paths.append(ssh_uri(ssh_spec, norm))
            else:
                paths.append(projects.path(checkout, name))

    def ref(value):
        return (
            bool(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_./-]*(?:[~^][0-9]*)?", value))
            and ".." not in value
        )

    def rev_range(value):
        if ref(value):
            return True
        for sep in ("...", ".."):
            if sep in value:
                left, _, right = value.partition(sep)
                return bool(left and right and ref(left) and ref(right) and ".." not in right)
        return False

    if "action" in a:
        action = a["action"]
        allowed = {
            "--short",
            "--branch",
            "--porcelain",
            "--porcelain=v1",
            "--stat",
            "--name-only",
            "--name-status",
            "--cached",
            "--staged",
            "--oneline",
            "--decorate",
            "--all",
            "--graph",
            "--abbrev-ref",
            "--show-toplevel",
            "--verify",
            "-n",
            "--no-patch",
        }
        if flags and (
            action in {"branches", "remotes", "tags", "stash_list"}
            or not all(x in allowed or re.fullmatch(r"-[1-9][0-9]{0,2}", x) or rev_range(x) for x in flags)
        ):
            raise PermissionError(t("approval.scope.git_inspection_args", directory=directory))
        return ("read",), paths

    sub = a["subcommand"]
    if sub in ("push", "fetch", "pull") and args == flags:
        # A remote name is owner configuration. Never interpret a caller-supplied URL or path as a remote.
        if ssh_spec is not None:
            remotes = projects.ssh.call(
                ssh_spec, "git_remotes", {"checkout": checkout}, timeout=15.0, retry_on_disconnect=True
            ).get("remotes", [])
        else:
            remotes = os.fsdecode(git(checkout, "remote")).splitlines()
        delete = sub == "push" and "--delete" in args
        upstream = sub == "push" and any(x in ("-u", "--set-upstream") for x in args)
        if delete and upstream:
            raise PermissionError(t("approval.scope.git_unsupported", directory=directory))
        parts = [x for x in args if x not in (("--delete", "-u", "--set-upstream") if sub == "push" else ())]
        if parts and (parts[0] not in remotes or not re.fullmatch(r"[A-Za-z0-9_][\w.-]*", parts[0])):
            raise PermissionError(t("approval.scope.git_remote", directory=directory))
        if len(parts) > 2 or (len(parts) == 2 and not ref(parts[1])) or (delete and len(parts) != 2):
            raise PermissionError(t("approval.scope.git_remote_branch", directory=directory))
        if sub == "push":
            return (("push", "delete") if delete else ("push",)), paths
        return (("write", "delete") if sub == "pull" else ("write",)), paths
    if sub == "commit":
        if len(args) == 2 and args[0] == "-m":
            return ("write",), paths
        raise PermissionError(t("approval.scope.git_commit_args", directory=directory))
    if sub in ("add", "rm", "restore"):
        if not flags and names:
            return (("delete",) if sub == "rm" else ("write",)), paths
        if sub in ("add", "restore") and not names and flags and all(not x.startswith("-") for x in flags):
            for name in flags:
                if not name or name[0] == ":" or any(c in name for c in "*?[") or ".." in Path(name).parts:
                    raise ValueError(t("approval.scope.explicit_git_paths", directory=directory))
                if ssh_spec is not None:
                    norm = normalize_remote_path(ssh_spec["ssh"]["remote_root"], f"{checkout}/{name}")
                    paths.append(ssh_uri(ssh_spec, norm))
                else:
                    paths.append(projects.path(checkout, name))
            return ("write",), paths
        raise PermissionError(t("approval.scope.git_path_args", directory=directory))
    if sub == "init" and not args:
        return ("write",), paths
    if sub in ("tag", "branch") and len(args) in (1, 2) and all(ref(x) for x in args):
        return ("write",), paths
    if sub in ("tag", "branch") and len(args) == 2 and args[0] in ("-d", "-D") and ref(args[1]):
        return ("delete",), paths
    if (
        (sub == "checkout" and len(args) in (2, 3) and args[0] == "-b" and all(ref(x) for x in args[1:]))
        or (sub == "switch" and len(args) in (2, 3) and args[0] == "--create" and all(ref(x) for x in args[1:]))
    ):
        return ("write", "delete"), paths
    if (
        sub in ("checkout", "switch", "merge", "rebase", "cherry-pick", "reset")
        and len(args) == 1
        and ref(args[0])
    ):
        return ("write", "delete"), paths
    raise PermissionError(t("approval.scope.git_unsupported", directory=directory))


class Resolver:
    def __init__(self, projects, store, plugin_tools):
        self.projects, self.store, self.plugin_tools = projects, store, plugin_tools

    def drive_root_disabled(self, spec):
        # Drive-root projects are unavailable until whole-disk access is allowed.
        return is_drive_root(spec["root"]) and not drive_roots_allowed(self.store.directory)

    def select(self, project=None, worktree=None, *, checkouts=None):
        config = self.projects.config
        spec = config["projects"].get(project or config["default"])
        if spec and self.drive_root_disabled(spec):
            raise PermissionError(t("approval.scope.drive_root_disabled", directory=self.store.directory))
        return self.projects.select(project, worktree, checkouts=checkouts)

    def project_roots(self, checkouts):
        result = {}
        for project, spec in self.projects.config["projects"].items():
            if is_ssh_spec(spec) or self.drive_root_disabled(spec):
                continue
            root = self.projects.guard(spec["root"])
            roots = {root}
            if root.is_dir() and (root / ".git").exists():
                roots.update(checkouts(root))
            result[project] = roots
        return result

    def owner(self, path, project_roots=None):
        if project_roots is None:
            project_roots = self.project_roots(self.projects.checkouts)
        # Nested registrations: a path may live inside several roots (e.g. a parent
        # workspace and a repository inside it). Collect matches first and prefer the
        # most specific (deepest) one; reject ambiguous ties and paths that merely
        # contain a registered checkout.
        matches = {}
        contains_checkout = False
        for project, roots in project_roots.items():
            for checkout in roots:
                if path.is_relative_to(checkout):
                    self.projects.path(checkout, str(path))
                    matches[project] = max(matches.get(project, 0), len(checkout.parts))
                elif checkout.is_relative_to(path):
                    contains_checkout = True
        if matches:
            best_depth = max(matches.values())
            winners = [project for project, depth in matches.items() if depth == best_depth]
            if len(winners) == 1:
                return winners[0]
            raise PermissionError(t("approval.scope.must_be_registered", directory=self.store.directory))
        for spec in self.projects.config["projects"].values():
            if not is_ssh_spec(spec) and self.drive_root_disabled(spec) and path.is_relative_to(Path(spec["root"])):
                raise PermissionError(t("approval.scope.drive_root_disabled", directory=self.store.directory))
        if contains_checkout:
            raise PermissionError(t("approval.scope.contains_checkout", directory=self.store.directory))
        raise PermissionError(t("approval.scope.must_be_registered", directory=self.store.directory))

    def handle(self, cid, kind, key, *, session=None):
        sess = session if session is not None else current_session.get()
        with self.store.read_tx() as db:
            row = db.execute(
                "SELECT * FROM handles WHERE id=? AND kind=?", (key, kind)
            ).fetchone()
            allowed = False
            if row:
                if row["cid"] == cid:
                    allowed = True
                elif (
                    isinstance(sess, dict)
                    and sess.get("token")
                    and row["session_token"] == sess["token"]
                    and self.store.is_gemini_sibling(
                        db, cid, row["cid"], instance=self.store.note_instance or None
                    )
                    and self.store.resolve_chat_session(db, cid, sess["token"]) is not None
                ):
                    allowed = True
        if not row or not allowed:
            raise PermissionError(t("approval.scope.unknown_handle", directory=self.store.directory))
        return row

    def _gitdir_owner(self, path, project_roots):
        # Git metadata directories legitimately sit under .git and gitdir/commondir
        # files routinely use relative ".." segments. Resolve first so Windows path
        # validation sees the real target, then enforce projects.guard() (protected
        # paths) and deepest-owner matching.
        resolved = self.projects.guard(Path(path).resolve())
        matches = {}
        for proj, roots in project_roots.items():
            for root in roots:
                if resolved.is_relative_to(root):
                    matches[proj] = max(matches.get(proj, 0), len(root.parts))
        if matches:
            best_depth = max(matches.values())
            winners = [proj for proj, depth in matches.items() if depth == best_depth]
            if len(winners) == 1:
                return resolved, winners[0]
        raise PermissionError(t("approval.scope.must_be_registered", directory=self.store.directory))

    def _validate_git_dir(self, checkout, project, project_roots):
        git_marker = checkout / ".git"
        if git_marker.is_symlink() or not git_marker.exists():
            raise PermissionError(t("approval.scope.not_a_git_repo", directory=self.store.directory))
        if git_marker.is_dir():
            _, marker_owner = self._gitdir_owner(git_marker, project_roots)
            if marker_owner != project:
                raise PermissionError(t("approval.scope.must_be_registered", directory=self.store.directory))
            return
        if not git_marker.is_file():
            raise PermissionError(t("approval.scope.not_a_git_repo", directory=self.store.directory))
        try:
            first_line = git_marker.read_bytes()[:4096].decode("utf-8").splitlines()[0].strip()
        except (OSError, UnicodeDecodeError, IndexError):
            raise PermissionError(t("approval.scope.not_a_git_repo", directory=self.store.directory)) from None
        if not first_line.startswith("gitdir:"):
            raise PermissionError(t("approval.scope.not_a_git_repo", directory=self.store.directory))
        raw_gitdir = first_line[len("gitdir:"):].strip()
        if not raw_gitdir:
            raise PermissionError(t("approval.scope.not_a_git_repo", directory=self.store.directory))
        target = Path(raw_gitdir)
        if not target.is_absolute():
            target = checkout / target
        resolved_gitdir, gitdir_owner = self._gitdir_owner(target, project_roots)
        if not resolved_gitdir.is_dir() or gitdir_owner != project:
            raise PermissionError(t("approval.scope.must_be_registered", directory=self.store.directory))
        commondir = resolved_gitdir / "commondir"
        if commondir.is_symlink():
            raise PermissionError(t("approval.scope.must_be_registered", directory=self.store.directory))
        if commondir.is_file():
            try:
                raw_common = commondir.read_bytes()[:4096].decode("utf-8").splitlines()[0].strip()
            except (OSError, UnicodeDecodeError, IndexError):
                raise PermissionError(t("approval.scope.not_a_git_repo", directory=self.store.directory)) from None
            if not raw_common:
                raise PermissionError(t("approval.scope.not_a_git_repo", directory=self.store.directory))
            common_target = Path(raw_common)
            if not common_target.is_absolute():
                common_target = resolved_gitdir / common_target
            resolved_common, common_owner = self._gitdir_owner(common_target, project_roots)
            if not resolved_common.is_dir() or common_owner != project:
                raise PermissionError(t("approval.scope.must_be_registered", directory=self.store.directory))

    def _resolve_ssh(self, cid, action, a):
        if not callable(getattr(self.projects, "ssh_spec", None)):
            return None
        if action in PROJECT_TOOLS:
            if a.get("project") and a["project"] not in self.projects.config["projects"]:
                raise PermissionError(t("approval.scope.unknown_project", directory=self.store.directory))
            match = self.projects.ssh_spec(a.get("project"))
            if match is None:
                return None
            if a.get("worktree") is not None:
                raise ValueError("Linked worktree override is not supported for SSH workspaces.")
            project, spec = match
            rroot = spec["ssh"]["remote_root"]
            rights = ("read",)
            detail = ""
            impact_args = {}
            if action in BATCH_EDIT_TOOLS:
                targets = [ssh_uri(spec, normalize_remote_path(rroot, item["path"])) for item in a["files"]]
            elif action == "read_project_files":
                targets = [ssh_uri(spec, normalize_remote_path(rroot, item["path"])) for item in a["files"]]
            else:
                rel = a.get("path", a.get("under", "."))
                targets = [ssh_uri(spec, normalize_remote_path(rroot, rel))]
            if action == "run_task":
                if a["task"] not in spec.get("tasks", {}):
                    raise PermissionError(t("approval.scope.unknown_task", directory=self.store.directory))
                rights = ("task:" + a["task"],)
                detail = " ".join(spec["tasks"][a["task"]]["argv"])
                impact_args = {"command": detail}
            elif action in ("apply_patch", "patch_project_files"):
                rights = ("read",) if a["dry_run"] else ("read", "write")
                if action == "patch_project_files":
                    impact_args = {"count": len(targets)}
            elif action == "write_project_files":
                rights = ("write",)
                impact_args = {"count": len(targets)}
            elif action == "delete_file":
                rights = ("read",) if a["mode"] == "preview" else ("delete",)
                detail = a["mode"]
            if action in _LEGACY_IMPACT_DETAILS:
                detail = _LEGACY_IMPACT_DETAILS[action].format(**impact_args)
            display_action = f"delete_file.{detail}" if action == "delete_file" else action
            return Scope(
                project,
                rights,
                targets,
                (action + " " + detail).strip()[:1800],
                checkout=ssh_uri(spec),
                impact_key=f"approval.impact.{display_action}",
                impact_args=impact_args,
            )

        if action in FILES or action == "move_file":
            values = (
                a["paths"]
                if action == "create_download_urls"
                else ([a["source"], a["destination"]] if action == "move_file" else [a["path"]])
            )
            resolved = [self.projects.resolve_ssh_target(v) for v in values]
            if not any(resolved):
                return None
            if not all(resolved):
                raise PermissionError(t("approval.scope.same_project", directory=self.store.directory))
            owners = {item[0] for item in resolved}
            if len(owners) != 1:
                raise PermissionError(t("approval.scope.same_project", directory=self.store.directory))
            project, spec = resolved[0][0], resolved[0][1]
            targets = [item[3] for item in resolved]
            rights = ("write", "delete") if action == "move_file" else (FILES[action],)
            impact_args = {}
            if action == "create_upload_url":
                impact_args = {"overwrite": a.get("overwrite", False)}
            elif action == "write_file":
                impact_args = {"count": len(a["content"]), "encoding": a["encoding"], "overwrite": a["overwrite"]}
            detail = _LEGACY_IMPACT_DETAILS[action].format(**impact_args) if action in _LEGACY_IMPACT_DETAILS else ""
            return Scope(
                project,
                rights,
                targets,
                (action + " " + detail).strip()[:1800],
                checkout=ssh_uri(spec),
                impact_key=f"approval.impact.{action}",
                impact_args=impact_args,
            )

        if action in ("git_read", "git_exec"):
            resolved = self.projects.resolve_ssh_target(a["repo_path"])
            if resolved is None:
                return None
            project, spec, rpath, _ = resolved
            rights, targets = scoped_git(a, rpath, self.projects, directory=self.store.directory, ssh_spec=spec)
            detail = json.dumps([a.get("action", a.get("subcommand")), *a["args"]], ensure_ascii=False)
            return Scope(
                project,
                rights,
                targets,
                (action + " " + detail).strip()[:1800],
                checkout=ssh_uri(spec),
                impact_key=f"approval.impact.{action}",
                impact_args={"args": detail},
            )
        return None

    def resolve(self, cid, action, a):
        if action in self.plugin_tools:
            return self.plugin_tools[action].resolve(self, cid, action, a)
        ssh_scope = self._resolve_ssh(cid, action, a)
        if ssh_scope is not None:
            return ssh_scope
        # This cache belongs to one resolution. The execution recheck calls resolve again.
        checkouts = cache(self.projects.checkouts)
        project_roots = None
        project = None
        rights = ("read",)
        detail = ""
        impact_args = {}
        if action in PROJECT_TOOLS:
            if a.get("project") and a["project"] not in self.projects.config["projects"]:
                raise PermissionError(t("approval.scope.unknown_project", directory=self.store.directory))
            project, spec, checkout = self.select(
                a.get("project"), a.get("worktree"), checkouts=checkouts
            )
            if action in BATCH_EDIT_TOOLS:
                paths = batch_paths(self.projects, checkout, (item["path"] for item in a["files"]))
            elif action == "read_project_files":
                paths = [self.projects.path(checkout, item["path"]) for item in a["files"]]
            else:
                paths = [self.projects.path(checkout, a.get("path", a.get("under", ".")))]
            if action == "run_task":
                if a["task"] not in spec["tasks"]:
                    raise PermissionError(t("approval.scope.unknown_task", directory=self.store.directory))
                rights = ("task:" + a["task"],)
                detail = " ".join(spec["tasks"][a["task"]]["argv"])
                impact_args = {"command": detail}
            elif action in ("apply_patch", "patch_project_files"):
                rights = ("read",) if a["dry_run"] else ("read", "write")
                if action == "patch_project_files":
                    impact_args = {"count": len(paths)}
            elif action == "write_project_files":
                rights = ("write",)
                impact_args = {"count": len(paths)}
            elif action == "delete_file":
                rights = ("read",) if a["mode"] == "preview" else ("delete",)
                detail = a["mode"]
        elif action in FILES or action == "move_file":
            values = (
                a["paths"]
                if action == "create_download_urls"
                else ([a["source"], a["destination"]] if action == "move_file" else [a["path"]])
            )
            paths = [self.projects.file_path(v) for v in values]
            rights = ("write", "delete") if action == "move_file" else (FILES[action],)
            if action == "create_upload_url":
                impact_args = {"overwrite": a.get("overwrite", False)}
            elif action == "write_file":
                impact_args = {"count": len(a["content"]), "encoding": a["encoding"], "overwrite": a["overwrite"]}
        elif action in ("git_read", "git_exec"):
            checkout = self.projects.file_path(a["repo_path"])
            project_roots = self.project_roots(checkouts)
            project = self.owner(checkout, project_roots)
            if action == "git_exec" and a.get("subcommand") == "init":
                self.select(project, checkouts=checkouts)
                if checkout not in project_roots[project]:
                    raise PermissionError(t("approval.scope.must_be_registered", directory=self.store.directory))
            else:
                self.select(project, checkouts=checkouts)
                if not checkout.is_dir():
                    raise FileNotFoundError(f"Checkout is not available: {checkout}")
                # Git otherwise walks up out of a plain nested workspace or follows
                # a symlink / gitdir pointer out of the project boundary.
                self._validate_git_dir(checkout, project, project_roots)
            rights, paths = scoped_git(a, checkout, self.projects, directory=self.store.directory)
            detail = json.dumps([a.get("action", a.get("subcommand")), *a["args"]], ensure_ascii=False)
            impact_args = {"args": detail}
        elif action in ("task_status", "cancel_task"):
            row = self.handle(cid, "task", a["job_id"])
            project, rights, paths = row["project"], (row["permission"],), [Path(row["target"])]
            detail = a["job_id"]
            impact_args = {"job_id": detail}
        elif action in POWER:
            project, _, checkout = self.select(a.get("project"))
            paths, rights = [checkout], ("power",)
        else:
            raise PermissionError(t("approval.scope.no_grant", directory=self.store.directory))
        if project_roots is None:
            project_roots = self.project_roots(checkouts)
        if action == "move_file":
            # Renaming a registered root or its ancestor would silently orphan
            # its registry entry, even if the caller owns both projects.
            if any(root.is_relative_to(paths[0]) for roots in project_roots.values() for root in roots):
                raise PermissionError(t("approval.scope.contains_checkout", directory=self.store.directory))
        if action in PROJECT_TOOLS - {"run_task", "file_access_scope"}:
            # The checkout resolves the relative path. Its deepest owner, not
            # the caller's choice of starting directory, authorizes the file.
            project = None
        if action in _LEGACY_IMPACT_DETAILS:
            detail = _LEGACY_IMPACT_DETAILS[action].format(**impact_args)
        display_action = f"delete_file.{detail}" if action == "delete_file" else action
        scope = self.target_scope(
            project, rights, paths, action, detail, project_roots=project_roots, cid=cid,
            impact_key=f"approval.impact.{display_action}", impact_args=impact_args,
        )
        if action in {"list_directory", "search_files", "file_access_scope", "git_read", "git_exec"}:
            scope.excluded_roots = self.scan_exclusions(cid, scope, paths[0], project_roots)
            if scope.excluded_roots and a.get("action") == "blame" and len(paths) != 2:
                raise PermissionError(t("approval.scope.explicit_git_paths", directory=self.store.directory))
            if action == "git_exec" and scope.excluded_roots and a["subcommand"] in {
                "checkout", "switch", "merge", "pull", "rebase", "cherry-pick", "reset", "commit", "push"
            }:
                raise PermissionError(t("approval.scope.contains_checkout", directory=self.store.directory))
        return scope

    def scan_exclusions(self, cid, scope, folder, project_roots):
        # Include already authorized descendants without asking for access to
        # unrelated projects. Never turn a parent approval into a child grant.
        hidden = {p for p in self.projects.protected if p.is_relative_to(folder)}
        children = {name: [p for p in roots if p.is_relative_to(folder)]
                    for name, roots in project_roots.items() if name != scope.project}
        if any(children.values()):
            with self.store.read_tx() as db:
                for name, roots in children.items():
                    if roots and scope.mode(self.store.policy(db, cid, name)[1]) != "allow":
                        hidden.update(roots)
        return tuple(sorted(hidden))

    def target_scope(self, project, rights, paths, action, detail="", *, project_roots=None, cid=None,
                     impact_key=None, impact_args=None):
        if project_roots is None:
            project_roots = self.project_roots(self.projects.checkouts)
        owners = list(dict.fromkeys(self.owner(p, project_roots) for p in paths))
        if not owners or (project and project != owners[0]):
            raise PermissionError(t("approval.scope.same_project", directory=self.store.directory))
        owner = owners[0]
        roots = [root for root in project_roots[owner] if all(p.is_relative_to(root) for p in paths)]
        checkout = max(roots, key=lambda root: len(root.parts), default=None)
        scope = Scope(
            owner, rights, [str(p) for p in paths], (action + " " + detail).strip()[:1800],
            checkout=str(checkout) if checkout else None,
            instruction_exclusions=tuple(p for name, trees in project_roots.items() if name != owner
                                         for p in trees if checkout and p.is_relative_to(checkout)),
            impact_key=impact_key, impact_args=impact_args or {},
        )
        if len(owners) > 1:
            # A batch in one checkout can span nested projects only when all
            # are already authorized. A single approval cannot grant its siblings.
            nested_move = action == "move_file" and any(
                all(path.is_relative_to(root) for path in paths)
                for roots in project_roots.values() for root in roots
            )
            if not nested_move and action not in BATCH_EDIT_TOOLS | {"read_project_files", "git_read", "git_exec"}:
                raise PermissionError(t("approval.scope.same_project", directory=self.store.directory))
            with self.store.read_tx() as db:
                for owner in owners:
                    revision, policy = self.store.policy(db, cid, owner)
                    if scope.mode(policy) != "allow":
                        raise PermissionError(t("approval.scope.same_project", directory=self.store.directory))
                    if owner != scope.project:
                        scope.additional_grants += ((owner, revision),)
        return scope
