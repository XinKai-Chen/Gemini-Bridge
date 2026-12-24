import asyncio
import ctypes
import hashlib
import os
import secrets
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Literal

from mcp.types import ToolAnnotations
from .project_tree import checked_path, regular_at


def signature(s):
    if os.name == "nt":
        # On Windows (Python 3.12+), os.fstat().st_ctime_ns reports NTFS ChangeTime
        # while path.lstat().st_ctime_ns reports CreationTime, causing false mismatches
        # on any file modified after creation.
        return (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns)
    return (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)


def mac_trash(path, parent):
    folder = Path.home() / ".Trash"
    folder.mkdir(mode=0o700, exist_ok=True)
    destination = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        rename = ctypes.CDLL(None, use_errno=True).renameatx_np
        rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
        if rename(parent, os.fsencode(path.name), destination, os.fsencode(path.name), 0x4):
            error = ctypes.get_errno()
            raise OSError(error, "Could not move into Trash without overwriting: " + os.strerror(error))
    finally:
        os.close(destination)


def gio_trash(path, parent):
    # Use the desktop Trash (original path + Restore); never fall back to unlink.
    env = {k: os.environ[k] for k in ("HOME","XDG_DATA_HOME","XDG_RUNTIME_DIR","DBUS_SESSION_BUS_ADDRESS") if k in os.environ}
    env.update(LC_ALL="C", PATH="/usr/bin:/bin", GIO_USE_VFS="local")
    res = subprocess.run(["/usr/bin/gio", "trash", "--", "./"+path.name],
                         cwd=f"/proc/self/fd/{parent}", pass_fds=(parent,), env=env,
                         capture_output=True, text=True, timeout=20)
    if res.returncode:
        raise RuntimeError("Desktop Trash refused the file; no permanent-delete fallback. " + res.stderr.strip()[:400])


def windows_trash(path, parent):
    from .windows_recycle import recycle
    recycle(path)


class ProjectTrash:
    def __init__(self, projects, trash=None):
        self.projects = projects
        self.trash = trash or {"win32": windows_trash, "darwin": mac_trash}.get(sys.platform, gio_trash)
        self.pending = {}
        self.lock = threading.Lock()

    def run(self, value, mode, token, project, worktree):
        ssh_match = self.projects.ssh_spec(project)
        if ssh_match is not None:
            if worktree is not None:
                raise ValueError("Linked worktree override is not supported for SSH workspaces.")
            _, spec = ssh_match
            return self.projects.ssh.call(
                spec,
                "delete_file",
                {"path": value, "mode": mode, "confirmation_token": token},
                timeout=25.0,
            )
        _, _, checkout = self.projects.select(project, worktree)
        path = checked_path(self.projects, checkout, value)
        if not stat.S_ISREG(path.lstat().st_mode):
            raise ValueError("Only one regular file can be trashed, not a directory or symlink.")
        with self.lock, regular_at(checkout, path) as (f, parent):
            now = time.monotonic()
            self.pending = {k:v for k,v in self.pending.items() if v[0] > now}
            sig = signature(os.fstat(f.fileno()))
            if sig[2] > 256*1024*1024:
                raise ValueError("The single-file Trash limit is 256 MiB.")
            if mode == "trash":
                record = self.pending.pop(token, None)
                if not record or record[1:4] != (str(checkout), str(path), sig):
                    raise ValueError("No matching current preview: expired, reused, wrong file or file changed.")
            elif token:
                raise ValueError("Only pass confirmation_token for the trash action.")
            digest = hashlib.file_digest(f, "sha256").hexdigest()
            current = path.lstat() if parent is None else os.stat(path.name, dir_fd=parent, follow_symlinks=False)
            if signature(current) != sig:
                raise ValueError("File changed during inspection; request a new preview.")
            info = {"path": str(path), "bytes": sig[2], "sha256": digest}
            if mode == "preview":
                if len(self.pending) >= 128:
                    self.pending.pop(next(iter(self.pending)))
                key = secrets.token_urlsafe(16)
                self.pending[key] = (now+180,str(checkout),str(path),sig,digest)
                return {**info, "state":"awaiting_confirmation", "confirmation_token":key, "expires_in_seconds":180,
                        "instruction":"Show the exact path; only trash after the user confirms this file."}
            if record[4] != digest:
                raise ValueError("File content no longer matches the preview.")
            self.trash(path,parent)
            return {**info, "state":"trashed","recovery":"Restore from the owner's desktop Trash."}


def add_trash(mcp, projects):
    instance = ProjectTrash(projects)
    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    async def delete_file(path: str, mode: Literal["preview","trash"]="preview", confirmation_token: str | None=None,
                          project: str | None=None, worktree: str | None=None) -> dict:
        """Move ONE regular file in a registered checkout to desktop Trash, never permanently delete. First preview; show the exact path for user approval, then call mode=trash with that preview's one-use token. Changed files, directories, symlinks and Git metadata are refused."""
        return await asyncio.to_thread(instance.run,path,mode,confirmation_token,project,worktree)
