"""Portable Windows policy cases and Windows-only tests of native OS primitives."""
import asyncio
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import MagicMock, patch

from gemini_bridge.command_policy import windows_prefix
from gemini_bridge.files import allow_new_unc, build_path_guard
from gemini_bridge.install_host import HOST, WINDOWS_BROWSERS, install_windows
from gemini_bridge.platform_files import (
    git_safe_directory_args,
    unc_anchor,
    validate_windows_path,
)
from gemini_bridge.settings import is_drive_root
from gemini_bridge.workspace_admin import workspace_name


class WindowsPolicies(unittest.TestCase):
    def test_paths(self):
        for path in (
            r"C:\项目\a.txt",
            r"D:\space here\readme.md",
            r"E:\界面",
            r"图片\图.png",
            r"\\192.168.1.10\share",
            r"\\192.168.1.10\share\repo\src\a.c",
            r"\\nas\code\readme.md",
        ):
            validate_windows_path(path)
        for path in (
            r"C:relative",
            r"\rooted",
            r"\\?\D:\file",
            r"\\.\pipe\demo",
            r"\\?\UNC\server\share\a.txt",
            r"\\server\IPC$\a",
            r"\\server\ADMIN$\a",
            r"\\server\C$\Windows",
            r"\\server",
            r"D:\a:stream",
            r"dir\NUL.txt",
            "com¹.png",
            "LPT9",
            "conout$",
            r"demo\..\outside",
            "trailing.",
            "bad ",
        ):
            with self.subTest(path=path), self.assertRaises(PermissionError):
                validate_windows_path(path)
        with self.assertRaises(PermissionError):
            validate_windows_path(r"\\server\share", allow_unc=False)

    def test_unc_and_network_helpers(self):
        self.assertEqual(unc_anchor(r"\\192.168.1.10\share\sub"), "\\\\192.168.1.10\\share\\")
        self.assertEqual(unc_anchor(r"//nas/code/sub"), "\\\\nas\\code\\")
        self.assertIsNone(unc_anchor(r"\\?\D:\file"))
        self.assertIsNone(unc_anchor(r"\\server\IPC$"))
        self.assertIsNone(unc_anchor(r"C:\local"))
        if os.name == "nt":
            self.assertEqual(workspace_name(Path(r"\\192.168.1.10\samba_code")), "samba_code")
            self.assertFalse(is_drive_root(r"\\192.168.1.10\samba_code"))
            self.assertEqual(
                git_safe_directory_args(Path(r"\\192.168.1.10\samba_code\repo")),
                [
                    "-c", "safe.directory=%(prefix)///192.168.1.10/samba_code/repo",
                    "-c", "safe.directory=//192.168.1.10/samba_code/repo",
                ],
            )
            with tempfile.TemporaryDirectory() as base:
                guard, _ = build_path_guard(
                    None, Path(base), allowed_unc_anchors=lambda: {"\\\\allowed\\share\\"},
                )
                with self.assertRaisesRegex(PermissionError, "outside registered workspaces"):
                    guard(r"\\evil.invalid\share\secret.txt")
                token = allow_new_unc.set(True)
                try:
                    # Only verifying the pre-resolve anchor gate is bypassed during owner registration.
                    with patch.object(Path, "resolve", return_value=Path(r"\\192.168.1.10\share\demo")), \
                         patch("gemini_bridge.files.check_reparse"):
                        self.assertEqual(guard(r"\\192.168.1.10\share\demo"), Path(r"\\192.168.1.10\share\demo"))
                finally:
                    allow_new_unc.reset(token)

    def test_powershell_prefix(self):
        self.assertEqual(windows_prefix(r'npm run test "D:\测试 项目"'), "npm")
        for command in ("pwsh -Command echo", "Remove-Item log", "rd x", "DISKPART.EXE",
                        "cmd /c dir", "iex test", "npm run a; npm run b", "npm `n task",
                        "npm $(test)", "npm --% arg", "npm 'unterminated", "npm > out"):
            with self.subTest(command=command):
                self.assertIsNone(windows_prefix(command))

    def test_native_manifests(self):
        registry = MagicMock()
        with tempfile.TemporaryDirectory() as base, patch.dict(sys.modules, winreg=registry):
            folder = Path(base)
            install_windows(folder, ["a" * 32])
            self.assertEqual(registry.CreateKeyEx.call_count, len(WINDOWS_BROWSERS))
            for vendor, family in WINDOWS_BROWSERS.items():
                self.assertIn(rf"Software\{vendor}\NativeMessagingHosts\{HOST}",
                              [call.args[1] for call in registry.CreateKeyEx.call_args_list])
                data = json.loads((folder / f"{family}-host.json").read_bytes())
                self.assertTrue(Path(data["path"]).is_file())
                self.assertIn("allowed_extensions" if family == "firefox" else "allowed_origins", data)

    def test_trash_signature_ignores_windows_ctime_drift(self):
        from types import SimpleNamespace
        from gemini_bridge import project_trash

        fstat_like = SimpleNamespace(st_dev=1, st_ino=2, st_size=10, st_mtime_ns=200, st_ctime_ns=200)
        lstat_like = SimpleNamespace(st_dev=1, st_ino=2, st_size=10, st_mtime_ns=200, st_ctime_ns=100)
        mutated = SimpleNamespace(st_dev=1, st_ino=2, st_size=10, st_mtime_ns=201, st_ctime_ns=201)
        with patch.object(project_trash.os, "name", "nt"):
            self.assertEqual(project_trash.signature(fstat_like), project_trash.signature(lstat_like))
            self.assertNotEqual(project_trash.signature(fstat_like), project_trash.signature(mutated))
        with patch.object(project_trash.os, "name", "posix"):
            self.assertNotEqual(project_trash.signature(fstat_like), project_trash.signature(lstat_like))

    def test_resolve_powershell_prefers_non_store_install(self):
        from gemini_bridge.windows_jobs import _resolve_powershell

        preferred = os.path.join(r"C:\Program Files", "PowerShell", "7", "pwsh.exe")
        with patch.dict(os.environ, {"PROGRAMFILES": r"C:\Program Files"}, clear=True), \
             patch("gemini_bridge.windows_jobs.os.path.isfile", side_effect=lambda p: p == preferred), \
             patch("gemini_bridge.windows_jobs.shutil.which", return_value=r"C:\WindowsApps\pwsh.exe") as which:
            self.assertEqual(_resolve_powershell(), preferred)
            which.assert_not_called()

        with patch.dict(os.environ, {"PROGRAMFILES": r"C:\Program Files"}, clear=True), \
             patch("gemini_bridge.windows_jobs.os.path.isfile", return_value=False), \
             patch("gemini_bridge.windows_jobs.shutil.which", side_effect=[r"C:\WindowsApps\pwsh.exe"]):
            self.assertEqual(_resolve_powershell(), r"C:\WindowsApps\pwsh.exe")

        with patch.dict(os.environ, {"PROGRAMFILES": r"C:\Program Files"}, clear=True), \
             patch("gemini_bridge.windows_jobs.os.path.isfile", return_value=False), \
             patch("gemini_bridge.windows_jobs.shutil.which", side_effect=[None, r"C:\Windows\System32\powershell.exe"]):
            self.assertEqual(_resolve_powershell(), r"C:\Windows\System32\powershell.exe")


@unittest.skipUnless(os.name == "nt", "requires Windows")
class WindowsRuntime(unittest.TestCase):
    def test_empty_job_waits_for_member_handle_to_signal(self):
        from gemini_bridge import windows_jobs as windows

        process = MagicMock()
        job = windows.PowerShellJob(MagicMock(), MagicMock())
        with (
            patch.object(windows.win32job, "QueryInformationJobObject", side_effect=[
                (123,), (), {"ActiveProcesses": 0}, {"ActiveProcesses": 0},
            ]),
            patch.object(windows.win32api, "OpenProcess", return_value=process),
            patch.object(windows.win32job, "IsProcessInJob", return_value=True),
            patch.object(windows.win32event, "SetEvent"),
            patch.object(windows.win32job, "TerminateJobObject"),
            patch.object(windows.win32event, "WaitForSingleObject", side_effect=[
                windows.win32event.WAIT_TIMEOUT, windows.win32event.WAIT_OBJECT_0,
            ]) as wait,
        ):
            job.terminate()  # Owner stop.
            job.terminate()  # Watcher cleanup after the launcher exits.
            self.assertTrue(job.has_pending_processes())
            self.assertFalse(job.has_pending_processes())
            wait.assert_called_with(process, 0)
            job.close()
        process.Close.assert_called_once()

    def test_member_query_failure_still_terminates_job(self):
        from gemini_bridge import windows_jobs as windows

        job = windows.PowerShellJob(MagicMock(), MagicMock())
        with (
            patch.object(windows.win32job, "QueryInformationJobObject",
                         side_effect=[OSError("query failed"), {"ActiveProcesses": 0}]),
            patch.object(windows.win32event, "SetEvent"),
            patch.object(windows.win32job, "TerminateJobObject") as terminate,
        ):
            job.terminate()
            terminate.assert_called_once_with(job.job, 1)
            with self.assertRaisesRegex(RuntimeError, "query failed"):
                job.has_pending_processes()
            job.close()

    def test_frame_through_windows_pipes(self):
        payload = json.dumps({"v": 1, "op": "unknown"}).encode().ljust(266)
        with tempfile.TemporaryDirectory() as state:
            output = subprocess.check_output([sys.executable, "-I", "-m", "gemini_bridge.native_host"],
                input=struct.pack("=I", len(payload)) + payload,
                env=dict(os.environ, GEMINI_BRIDGE_STATE_DIR=state))
        self.assertEqual(struct.unpack("=I", output[:4])[0], len(output) - 4)
        self.assertFalse(json.loads(output[4:])["ok"])

    def test_powershell_output_and_exit_code(self):
        from gemini_bridge.command_runtime import CommandJobs

        async def run(cwd):
            jobs = CommandJobs()
            try:
                result = await jobs.run("Write-Output '本机命令'; exit 7", cwd, "connection", "project", 15, False)
                self.assertEqual(result.exit_code, 7)
                self.assertIn("本机命令", result.stdout_tail)
            finally:
                await jobs.shutdown()

        with tempfile.TemporaryDirectory() as folder:
            asyncio.run(run(Path(folder)))

    def test_powershell_survives_windowed_interpreter(self):
        from gemini_bridge.command_runtime import CommandJobs
        from gemini_bridge.windows_jobs import supervisor_python

        console = Path(sys.executable)
        windowed = console.with_name(console.stem + "w" + console.suffix)
        if not windowed.is_file():
            self.skipTest("requires a pythonw.exe next to the test interpreter")
        with patch.object(sys, "executable", str(windowed)):
            self.assertEqual(Path(supervisor_python()), console)

        async def run(cwd):
            jobs = CommandJobs()
            try:
                with patch.object(sys, "executable", str(windowed)):
                    result = await jobs.run("Write-Output '无窗口解释器'", cwd, "connection", "project", 30, False)
                self.assertEqual(result.exit_code, 0, result.stderr_tail)
                self.assertIn("无窗口解释器", result.stdout_tail)
            finally:
                await jobs.shutdown()

        with tempfile.TemporaryDirectory() as folder:
            asyncio.run(run(Path(folder)))

    def test_powershell_runs_external_win32_executable(self):
        from gemini_bridge.command_runtime import CommandJobs

        if shutil.which("git"):
            command = "git --version"
            expected = "git version"
        else:
            command = "cmd.exe /c echo win32-ok"
            expected = "win32-ok"

        async def run(cwd):
            jobs = CommandJobs()
            try:
                result = await jobs.run(command, cwd, "connection", "project", 25, False)
                self.assertEqual(result.exit_code, 0, (result.state, result.stderr_tail))
                self.assertEqual(result.state, "succeeded", result.stderr_tail)
                self.assertIn(expected, result.stdout_tail)
            finally:
                await jobs.shutdown()

        with tempfile.TemporaryDirectory() as folder:
            asyncio.run(run(Path(folder)))

    @unittest.skipUnless(shutil.which("pwsh"), "requires PowerShell 7")
    def test_owner_stop_terminates_real_pwsh7_and_child(self):
        import win32api
        import win32con
        import win32event
        import win32job
        from contextlib import ExitStack
        from gemini_bridge.command_runtime import CommandJobs

        async def run(cwd):
            jobs = CommandJobs()
            (cwd / "child.py").write_text(
                "import os, time; from pathlib import Path; Path('child.pid').write_text(str(os.getpid())); "
                "time.sleep(3); Path('child-late').touch()", encoding="utf-8")
            python = sys.executable.replace("'", "''")
            script = ("if ($PSVersionTable.PSVersion.Major -lt 7) { exit 124 }; "
                      "[IO.File]::WriteAllText((Join-Path $pwd 'shell.pid'), [string]$PID); "
                      f"& '{python}' child.py; Set-Content shell-late late")
            result = await jobs.run(script, cwd, "owner", "project", 1, True)
            job = jobs.lookup(result.job_id, "owner")
            try:
                async with asyncio.timeout(20):
                    while not (cwd / "child.pid").is_file():
                        self.assertFalse(job.done.is_set(), job.result().stderr_tail)
                        await asyncio.sleep(.03)
                with ExitStack() as handles:
                    processes = []
                    for label in ("shell", "child"):
                        pid = int((cwd / (label + ".pid")).read_text())
                        process = win32api.OpenProcess(win32con.SYNCHRONIZE | win32con.PROCESS_QUERY_INFORMATION,
                                                       False, pid)
                        handles.callback(process.Close)
                        self.assertTrue(win32job.IsProcessInJob(process, job.windows_job.job), label)
                        processes.append(process)
                    self.assertEqual((await jobs.stop(job, "interrupted")).state, "interrupted")
                    for process in processes:
                        self.assertEqual(win32event.WaitForSingleObject(process, 0), win32event.WAIT_OBJECT_0)
                await asyncio.sleep(3.1)
                self.assertFalse(list(cwd.glob("*-late")))
            finally:
                await jobs.shutdown()

        with tempfile.TemporaryDirectory() as folder:
            asyncio.run(run(Path(folder)))

    def test_job_closes_child_and_grandchild(self):
        from gemini_bridge.windows_jobs import contained
        with tempfile.TemporaryDirectory() as folder:
            started = Path(folder, "started")
            late = Path(folder, "late")
            child = "from pathlib import Path; import time; Path('started').touch(); time.sleep(1); Path('late').touch()"
            parent = "import subprocess,sys; subprocess.run([sys.executable,'-c',sys.argv[1]])"
            job, argv = contained([sys.executable, "-c", parent, child])
            with subprocess.Popen(argv, cwd=folder) as proc:
                try:
                    deadline = time.monotonic() + 12
                    while not started.exists() and proc.poll() is None and time.monotonic() < deadline:
                        time.sleep(.02)
                    self.assertTrue(started.exists())
                finally:
                    job.Close()
                proc.wait(5)
            time.sleep(1.1)
            self.assertFalse(late.exists())

    def test_junction(self):
        from gemini_bridge.platform_files import open_read
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            outside = base / "outside"
            outside.mkdir()
            (outside / "file").write_bytes(b"keep")
            junction = base / "junction"
            subprocess.run([os.environ["COMSPEC"], "/d", "/c", "mklink", "/J", str(junction), str(outside)],
                           check=True, capture_output=True)
            try:
                with self.assertRaises(PermissionError):
                    open_read(junction / "file")
            finally:
                junction.rmdir()

    def test_atomic_publish(self):
        from gemini_bridge.platform_files import windows_move
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            protected = base / "original.txt"
            protected.write_bytes(b"keep")
            source = base / "stage"
            source.write_bytes(b"new")
            with self.assertRaises(FileExistsError):
                windows_move(source, protected, False)
            self.assertEqual(protected.read_bytes(), b"keep")
            windows_move(source, protected, True)
            self.assertEqual(protected.read_bytes(), b"new")

    def test_delete_file_preview_and_trash_modified_file(self):
        from gemini_bridge.project_registry import Projects
        from gemini_bridge.project_trash import ProjectTrash

        trashed = []
        with tempfile.TemporaryDirectory() as folder:
            base = Path(folder)
            project_dir = base / "repo"
            state_dir = base / "state"
            project_dir.mkdir()
            state_dir.mkdir()
            target = project_dir / "edited.txt"
            target.write_text("v1", encoding="utf-8")
            time.sleep(0.05)
            target.write_text("v2-modified", encoding="utf-8")

            config = state_dir / "projects.json"
            config.write_text(json.dumps({
                "default": "demo",
                "projects": {"demo": {"root": str(project_dir), "instructions": [], "tasks": {}}},
            }), encoding="utf-8")
            with (
                patch.object(Path, "home", return_value=base / "fake-home"),
                patch.dict(os.environ, {"LOCALAPPDATA": str(base / "local"), "APPDATA": str(base / "roaming")}),
            ):
                projects = Projects(config, base, state_dir)
                trash = ProjectTrash(projects, trash=lambda p, parent: trashed.append((p, parent)))

                preview = trash.run("edited.txt", "preview", None, None, None)
                self.assertEqual(preview["state"], "awaiting_confirmation")
                result = trash.run("edited.txt", "trash", preview["confirmation_token"], None, None)
                self.assertEqual(result["state"], "trashed")
                self.assertEqual(trashed, [(target.resolve(), None)])

                preview2 = trash.run("edited.txt", "preview", None, None, None)
                target.write_text("v3-changed-after-preview", encoding="utf-8")
                with self.assertRaises(ValueError):
                    trash.run("edited.txt", "trash", preview2["confirmation_token"], None, None)
