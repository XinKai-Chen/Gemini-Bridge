"""End-to-end tests for SSH remote workspaces using local stdio pipes to remote_agent.py."""
import asyncio
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from gemini_bridge.cli import edit_projects
from gemini_bridge.command_policy import command_prefix, posix_command_prefix, valid_prefixes
from gemini_bridge.command_runtime import register_commands
from gemini_bridge.control_store import KEYS
from gemini_bridge.files import add_file_tools
from gemini_bridge.git_tools import add_git_tools
from gemini_bridge.native_host import dispatch as native_dispatch
from gemini_bridge.owner_auth import OwnerAuth
from gemini_bridge.permission_engine import Permissions, ProtectedMCP
from gemini_bridge.permission_scope import preview
from gemini_bridge.plugins import PluginContext
from gemini_bridge.project_edit import add_edit_tools
from gemini_bridge.project_registry import Projects
from gemini_bridge.project_trash import add_trash
from gemini_bridge.project_tree import add_search
from gemini_bridge.ssh_transport import (
    SshManager,
    normalize_remote_path,
    ssh_uri,
    ssh_workspace_name,
    validate_ssh_config,
)
from gemini_bridge.workspace_admin import WorkspaceAdmin
from gemini_bridge.settings import is_drive_root, write_json

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDrsAAAAASUVORK5CYII="
)


def _local_pipe_spawn(cfg, agent_bytes, agent_hash):
    """Spawn remote_agent.py directly as a local subprocess to test the full RPC pipeline."""
    agent_path = Path(__file__).resolve().parents[1] / "gemini_bridge" / "remote_agent.py"
    env = dict(os.environ)
    env["GEMINI_BRIDGE_REMOTE_STATE_DIR"] = str(Path(cfg["remote_root"]).parent / "_remote_state")
    proc = subprocess.Popen(
        [sys.executable, "-u", str(agent_path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
        env=env,
    )
    return proc, False


class Owner(OwnerAuth):
    def connections(self):
        return {"fixture-link": "Fixture"}


class SshValidationTests(unittest.TestCase):
    def test_validate_ssh_config_accepts_valid_and_rejects_injection(self):
        cfg = validate_ssh_config("xinkai@build-srv", "/home/xinkai/repo/", port=2222)
        self.assertEqual(cfg, {
            "host": "build-srv",
            "remote_root": "/home/xinkai/repo",
            "user": "xinkai",
            "port": 2222,
            "python": "python3",
        })
        self.assertEqual(ssh_uri(cfg), "ssh://xinkai@build-srv:2222/home/xinkai/repo")
        self.assertEqual(ssh_workspace_name("build-srv", "/home/xinkai/atbm_wifi_coeus"), "atbm_wifi_coeus")
        self.assertFalse(is_drive_root("ssh://build-srv/"))

        bad_hosts = ["-oProxyCommand=evil", "host;rm -rf /", "host name", "", "host\nfoo"]
        for bad in bad_hosts:
            with self.subTest(bad_host=bad), self.assertRaises(ValueError):
                validate_ssh_config(bad, "/home/user/repo")

        for bad_root in ("relative/path", "/home/../etc", "/home/user\x00/a", ""):
            with self.subTest(bad_root=bad_root), self.assertRaises(ValueError):
                validate_ssh_config("build-srv", bad_root)

        with self.assertRaises(ValueError):
            validate_ssh_config("build-srv", "/home/user/repo", port=99999)
        with self.assertRaises(ValueError):
            validate_ssh_config("build-srv", "/home/user/repo", python_bin="-c")

    def test_normalize_remote_path_blocks_escape_and_git(self):
        self.assertEqual(normalize_remote_path("/home/u/repo", "src/main.c"), "/home/u/repo/src/main.c")
        self.assertEqual(normalize_remote_path("/home/u/repo", "/home/u/repo/a/b.h"), "/home/u/repo/a/b.h")
        self.assertEqual(
            normalize_remote_path("/home/u/repo", "ssh://srv/home/u/repo/Makefile"),
            "/home/u/repo/Makefile",
        )
        for bad in ("../secret", "/etc/passwd", ".git/config", "sub/.git/HEAD", "/home/u/other/a.c"):
            with self.subTest(bad=bad), self.assertRaises(PermissionError):
                normalize_remote_path("/home/u/repo", bad)

    def test_posix_command_prefix_works_even_on_windows_host(self):
        self.assertEqual(posix_command_prefix("make -j8"), "make")
        self.assertEqual(posix_command_prefix("cmake --build build"), "cmake")
        self.assertEqual(command_prefix("make -j8", posix=True), "make")
        self.assertIsNone(posix_command_prefix("make -j8 && rm -rf /"))
        self.assertIsNone(posix_command_prefix("sudo make install"))
        self.assertTrue(valid_prefixes(["make", "pytest", "cmake"]))


class SshRemoteEndToEndTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        if os.name == "nt":
            self.enterContext(patch.object(Path, "home", return_value=root / "_fake_home"))
            self.enterContext(patch.dict(os.environ, {
                "LOCALAPPDATA": str(root / "_local"),
                "APPDATA": str(root / "_roaming"),
            }))
        self.remote_dir = root / "remote_repo"
        self.remote_dir.mkdir()
        (self.remote_dir / "src").mkdir()
        (self.remote_dir / "src" / "main.c").write_text("int main() {\n    return 0;\n}\n", encoding="utf-8")
        (self.remote_dir / "AGENTS.md").write_text("Always run make check.\n", encoding="utf-8")
        (self.remote_dir / "shot.png").write_bytes(PNG)

        self.state = root / "state"
        self.state.mkdir()

        # On Windows, Path.as_posix() produces 'C:/...'; remote_agent.py runs locally in this test
        # so we keep the real path string in remote_root for local subprocess execution.
        remote_root_str = self.remote_dir.as_posix()
        self.ssh_cfg = {
            "host": "build-srv",
            "remote_root": remote_root_str,
            "user": None,
            "port": None,
            "python": sys.executable,
        }
        uri = f"ssh://build-srv/{remote_root_str.lstrip('/')}"
        self.registry_path = self.state / "projects.json"
        registry = {
            "default": "remote-demo",
            "projects": {
                "remote-demo": {
                    "kind": "ssh",
                    "root": uri,
                    "ssh": self.ssh_cfg,
                    "instructions": [],
                    "tasks": {},
                }
            },
        }
        write_json(self.registry_path, registry)
        self.projects = Projects(self.registry_path, root, self.state, ssh_spawn_fn=_local_pipe_spawn)
        self.addCleanup(self.projects.ssh.close_all)
        self.auth = Owner(self.state / "owner.sqlite3", "https://demo.example.invalid", "fixture")

        mcp = ProtectedMCP("ssh fixture")
        add_file_tools(mcp, root, self.state, projects=self.projects)
        add_edit_tools(mcp, self.projects)
        add_search(mcp, self.projects)
        add_trash(mcp, self.projects)
        add_git_tools(mcp, root, self.state, self.projects)
        ctx = PluginContext(mcp, self.projects, self.state, self.auth)
        register_commands(ctx)
        ctx.capabilities["command"] = True
        self.engine = Permissions(mcp, self.projects, self.auth, self.state / "control.sqlite3", ctx)
        policy = dict.fromkeys(KEYS, "allow")
        policy.update(connectionId="fixture-link", tasks={}, plugins={}, command="allow", commandAllowPrefixes=[])
        self.engine.store.save("remote-demo", policy, 0, self.projects.config["projects"], set(), commands=True)

    @staticmethod
    def _payload(res):
        if res.structuredContent is not None:
            return res.structuredContent
        return json.loads(res.content[0].text)

    async def test_scope_list_read_search_edit_batch_write_move_delete_and_command(self):
        # 1. file_access_scope reports ssh workspace metadata & inline instructions
        scope_data = self._payload(await self.engine.call("fixture-link", "file_access_scope", {}))
        self.assertEqual(scope_data["workspace_kind"], "ssh")
        self.assertEqual(scope_data["ssh_host"], "build-srv")
        self.assertEqual(len(scope_data["inline_instructions"]), 1)
        self.assertIn("make check", scope_data["inline_instructions"][0]["content"])

        # 2. list_directory & search_files
        ls = self._payload(await self.engine.call("fixture-link", "list_directory", {"path": "."}))
        names = [e["name"] for e in ls["entries"]]
        self.assertIn("src", names)
        self.assertIn("AGENTS.md", names)

        found = self._payload(await self.engine.call("fixture-link", "search_files", {"query": "return 0", "mode": "text"}))
        self.assertEqual(len(found["matches"]), 1)
        self.assertEqual(found["matches"][0]["path"], "src/main.c")

        # 3. read_lines -> preview diff -> apply_patch
        page = self._payload(await self.engine.call("fixture-link", "read_lines", {"path": "src/main.c"}))
        sha = page["sha256"]
        self.assertIn("return 0;", page["text"])

        scope = self.engine.resolver.resolve(
            "fixture-link",
            "apply_patch",
            {
                "path": "src/main.c",
                "expected_sha256": sha,
                "edits": [{"old_text": "return 0;", "new_text": "return 42;"}],
                "dry_run": False,
                "return_diff": True,
                "project": None,
                "worktree": None,
            },
        )
        sig, diff_preview = preview(
            "apply_patch",
            {
                "path": "src/main.c",
                "expected_sha256": sha,
                "edits": [{"old_text": "return 0;", "new_text": "return 42;"}],
            },
            scope,
            projects=self.projects,
        )
        self.assertTrue(sig)
        self.assertIn("-    return 0;", diff_preview)
        self.assertIn("+    return 42;", diff_preview)

        patched = self._payload(
            await self.engine.call(
                "fixture-link",
                "apply_patch",
                {
                    "path": "src/main.c",
                    "expected_sha256": sha,
                    "edits": [{"old_text": "return 0;", "new_text": "return 42;"}],
                    "return_diff": True,
                },
            )
        )
        self.assertTrue(patched["written"])
        self.assertIn("return 42;", (self.remote_dir / "src" / "main.c").read_text(encoding="utf-8"))

        # Stale SHA must be rejected
        with self.assertRaisesRegex(Exception, "Stale sha256"):
            await self.engine.call(
                "fixture-link",
                "apply_patch",
                {
                    "path": "src/main.c",
                    "expected_sha256": sha,
                    "edits": [{"old_text": "return 42;", "new_text": "return 1;"}],
                },
            )

        # 4. write_file, create_directory, move_file, delete_file (two-step recoverable trash)
        await self.engine.call("fixture-link", "create_directory", {"path": "build"})
        self.assertTrue((self.remote_dir / "build").is_dir())
        await self.engine.call("fixture-link", "write_file", {"path": "build/out.txt", "content": "hello ssh\n"})
        await self.engine.call("fixture-link", "move_file", {"source": "build/out.txt", "destination": "build/moved.txt"})
        rf = self._payload(await self.engine.call("fixture-link", "read_file", {"path": "build/moved.txt"}))
        self.assertEqual(rf["content"], "hello ssh\n")

        prev_del = self._payload(await self.engine.call("fixture-link", "delete_file", {"path": "build/moved.txt", "mode": "preview"}))
        token = prev_del["confirmation_token"]
        trashed = self._payload(
            await self.engine.call(
                "fixture-link", "delete_file", {"path": "build/moved.txt", "mode": "trash", "confirmation_token": token}
            )
        )
        self.assertEqual(trashed["state"], "trashed")
        self.assertFalse((self.remote_dir / "build" / "moved.txt").exists())
        self.assertTrue(Path(trashed["trash_path"]).is_file())

        # 5. run_command + command_status + stop_command
        cmd_res = self._payload(
            await self.engine.call(
                "fixture-link",
                "run_command",
                {"command": "echo remote_build_ok", "cwd": "."},
            )
        )
        self.assertEqual(cmd_res["state"], "succeeded")
        self.assertEqual(cmd_res["exit_code"], 0)
        self.assertIn("remote_build_ok", cmd_res["stdout_tail"])

        # Background command + stop_command
        bg = self._payload(
            await self.engine.call(
                "fixture-link",
                "run_command",
                {"command": f'"{sys.executable}" -c "import time; time.sleep(30)"', "cwd": ".", "background": True},
            )
        )
        self.assertEqual(bg["state"], "running")
        stopped = self._payload(await self.engine.call("fixture-link", "stop_command", {"job_id": bg["job_id"]}))
        self.assertIn(stopped["state"], ("cancelled", "failed", "succeeded"))

        # 6. Remote image read stages real file for Gemini Web attachment
        ticket = self.engine.store.chat_ticket(self.auth.issuer, "fixture-link", "/app/ssh-chat")["sessionToken"]
        img_res = await self.engine.call("fixture-link", "read_image", {"path": "shot.png", "session_id": ticket})
        img_payload = json.loads(img_res.content[0].text)
        self.assertEqual(img_payload["status"], "staged_for_web_attachment")
        self.assertEqual(img_payload["mime_type"], "image/png")

        # 7. Remote git_exec init + git_read status
        git_init = self._payload(
            await self.engine.call(
                "fixture-link", "git_exec", {"repo_path": ".", "subcommand": "init", "args": [], "session_id": ticket}
            )
        )
        self.assertEqual(git_init["exit_code"], 0)
        git_st = self._payload(
            await self.engine.call(
                "fixture-link",
                "git_read",
                {"repo_path": ".", "action": "status", "args": ["--short"], "session_id": ticket},
            )
        )
        self.assertEqual(git_st["exit_code"], 0)
        self.assertIn("AGENTS.md", git_st["stdout"])

    async def test_cli_offline_and_workspace_admin_add_ssh(self):
        with TemporaryDirectory() as tmp:
            state_dir = Path(tmp)
            write_json(state_dir / "projects.json", {"default": None, "projects": {}})
            args = SimpleNamespace(
                command="add-ssh",
                host="dev@linux-box",
                remote_path="/home/dev/kernel",
                name="kernel-ssh",
                user=None,
                port=2200,
                python="python3",
                default=True,
                replace=False,
            )
            added = edit_projects(state_dir, args)
            self.assertEqual(added, "kernel-ssh")
            saved = json.loads((state_dir / "projects.json").read_text(encoding="utf-8"))
            self.assertEqual(saved["default"], "kernel-ssh")
            self.assertEqual(saved["projects"]["kernel-ssh"]["kind"], "ssh")
            self.assertEqual(saved["projects"]["kernel-ssh"]["root"], "ssh://dev@linux-box:2200/home/dev/kernel")

        admin = WorkspaceAdmin(self.projects, self.engine.store, self.auth.issuer, self.registry_path, write_json)
        res = admin.add_ssh("srv2", "/opt/work/app", name="app-ssh", port=2222)
        self.assertEqual(res["id"], "app-ssh")
        self.assertEqual(res["kind"], "ssh")
        self.assertEqual(res["path"], "ssh://srv2:2222/opt/work/app")

    async def test_native_add_ssh_saves_only_after_a_successful_directory_probe(self):
        admin = WorkspaceAdmin(self.projects, self.engine.store, self.auth.issuer, self.registry_path, write_json)
        request = {"v": 1, "op": "projects.addSsh", "host": "build-alias", "user": "dev",
                   "port": 2222, "remoteRoot": "/opt/work/app", "name": "web-ssh"}
        async with admin.listen():
            with patch("gemini_bridge.native_host.health", return_value=(self.auth.issuer, {})), \
                 patch("gemini_bridge.workspace_admin.SshManager") as manager:
                probe = manager.return_value.probe
                probe.side_effect = ConnectionError("Permission denied (publickey)")
                failed = await asyncio.to_thread(native_dispatch, request, self.state)
                self.assertEqual(failed["error"]["code"], "ssh_connection_failed")
                self.assertNotIn("web-ssh", self.projects.config["projects"])

                probe.side_effect = None
                probe.return_value = {"is_dir": False}
                missing = await asyncio.to_thread(native_dispatch, request, self.state)
                self.assertEqual(missing["error"]["code"], "invalid_path")
                self.assertNotIn("web-ssh", self.projects.config["projects"])

                probe.return_value = {"is_dir": True}
                added = await asyncio.to_thread(native_dispatch, request, self.state)
                self.assertTrue(added["ok"], added)
                self.assertEqual(added["data"]["path"], "ssh://dev@build-alias:2222/opt/work/app")
                self.assertEqual(manager.return_value.close_all.call_count, 3)
                dash = await asyncio.to_thread(native_dispatch, {"v": 1, "op": "dashboard.get"}, self.state)
                self.assertTrue(dash["data"]["capabilities"]["workspaceAddSsh"])
                self.assertIn("web-ssh", [item["id"] for item in dash["data"]["projects"]])
                self.assertFalse(any(p["projectId"] == "web-ssh" for p in dash["data"]["policies"]))


if __name__ == "__main__":
    unittest.main()
