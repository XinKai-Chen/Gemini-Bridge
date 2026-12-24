import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from mcp.shared.memory import create_connected_server_and_client_session

from gemini_bridge.service import SERVER_INSTRUCTIONS, build_app, server_instructions
from gemini_bridge.permission_engine import ProtectedMCP


class DiscoveryMetadataTests(unittest.TestCase):
    def test_server_instructions_and_tool_descriptions(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            project = tmp_path / "demo"
            project.mkdir()
            state = tmp_path / "state"
            state.mkdir()
            (state / "projects.json").write_text(
                json.dumps({"default": "demo", "projects": {"demo": {"root": str(project), "instructions": [], "tasks": {}}}}),
                encoding="utf-8",
            )

            # Capture the ProtectedMCP instance built by build_app
            created = []
            original_init = ProtectedMCP.__init__

            def spy_init(self, *args, **kwargs):
                created.append(self)
                return original_init(self, *args, **kwargs)

            ProtectedMCP.__init__ = spy_init
            try:
                build_app(state, 48765, "https://example.invalid", nonce="test-nonce")
            finally:
                ProtectedMCP.__init__ = original_init

            self.assertEqual(len(created), 1)
            mcp = created[0]
            self.assertEqual(mcp.instructions, SERVER_INSTRUCTIONS)
            self.assertEqual(mcp._mcp_server.instructions, SERVER_INSTRUCTIONS)

            for keyword in ("local code", "本地代码", "本机项目目录", "file_access_scope", "cloud sandbox", "inline backticks", "file manager"):
                self.assertIn(keyword, mcp.instructions)
            self.assertEqual("window_screenshot" in mcp.instructions, sys.platform == "win32")

            async def verify_protocol():
                async with create_connected_server_and_client_session(mcp._mcp_server) as session:
                    init = await session.initialize()
                    self.assertEqual(init.instructions, SERVER_INSTRUCTIONS)
                    self.assertIn("GB_FILES_V1", init.instructions)
                    self.assertIn("Copy file_card_reply.block verbatim", " ".join(init.instructions.split()))
                    self.assertIn("keeping each fileRef exact", init.instructions)
                    self.assertIn(
                        "仅在执行用户当前任务需要时调用本机工具。不要为了等待用户插话、维持会话或监视状态而建立长时间等待，"
                        "也不要周期性轮询工具。任务完成后停止调用；用户提出新需求时再继续工作。"
                        "用户插话先保存在本机，等下一次正常调用工具时随结果返回。",
                        init.instructions,
                    )
                    return {tool.name: tool for tool in (await session.list_tools()).tools}

            tools = asyncio.run(verify_protocol())
            self.assertEqual("window_screenshot" in tools, sys.platform == "win32")
            self.assertEqual("list_windows" in tools, sys.platform == "win32")
            expected_keywords = {
                "file_access_scope": ("本地代码", "本机项目目录", "云端工作区"),
                "list_directory": ("列出本机目录", "local directory"),
                "read_file": ("读取本机文件", "local file"),
                "read_image": ("图片", "local project"),
                "write_file": ("本机", "local file"),
                "read_lines": ("按行号读取本机项目代码", "local UTF-8"),
                "read_project_files": ("批量读取本机项目", "local project"),
                "apply_patch": ("精准修改本机代码", "local project file"),
                "search_files": ("在本机项目/本地代码里", "local project"),
                "git_read": ("查看本机 Git 仓库", "local repository"),
                "git_exec": ("对本机 Git 仓库执行", "local repository"),
                "run_command": ("在本机项目目录运行终端命令", "local project directory"),
                "run_task": ("运行本机项目预设任务", "local project task"),
            }
            for name, phrases in expected_keywords.items():
                self.assertIn(name, tools, f"Missing tool {name}")
                desc = tools[name].description or ""
                for phrase in phrases:
                    self.assertIn(phrase, desc, f"Tool {name} missing phrase {phrase!r}")

    def test_windows_screenshot_instructions_are_win32_only(self):
        win_text = server_instructions("win32")
        self.assertIn("list_windows", win_text)
        self.assertIn("window_screenshot", win_text)
        self.assertIn("use read_image if your client renders MCP image content", win_text)
        self.assertIn("or create_download_url otherwise", win_text)
        for non_win in ("linux", "darwin"):
            other_text = server_instructions(non_win)
            self.assertNotIn("list_windows", other_text)
            self.assertNotIn("window_screenshot", other_text)
            self.assertIn("file_access_scope", other_text)

    def test_skill_template_exists_and_uses_safe_phrasing(self):
        repo_root = Path(__file__).resolve().parents[2]
        skill = repo_root / "skills" / "gemini-bridge-local-code" / "SKILL.md"
        self.assertTrue(skill.is_file(), "Skill template missing")
        text = skill.read_text(encoding="utf-8")
        self.assertTrue(text.startswith("---\n"))
        self.assertIn("name: gemini-bridge-local-code", text)
        self.assertIn("本地代码", text)
        self.assertIn("file_access_scope", text)
        self.assertNotIn("控制我电脑", text)
        self.assertNotIn("控制电脑", text)


if __name__ == "__main__":
    unittest.main()
