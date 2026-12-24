from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import MagicMock, Mock, patch

from gemini_bridge.desktop_toolbar import (
    NATIVE_ISLAND_ENV,
    ToolbarHost,
    ToolbarApi,
    capsule_contains,
    dwm_transparency_available,
)


class ToolbarTest(TestCase):
    def setUp(self):
        self.island = SimpleNamespace(
            visible_client=(42, 3), checked=(42, 3), show_console=Mock()
        )
        self.host = ToolbarHost(self.island, Mock(), Mock())
        self.api = ToolbarApi(self.host)
        self.host.frame = ((100, 150, 520, 37), True)
        self.host.api.dispatch.return_value = dict(
            ok=True,
            data=dict(capabilities=dict(sessionTickets=True), sessionToken="example"),
        )

    def _win32_con(self):
        return SimpleNamespace(
            GWL_EXSTYLE=-20,
            WS_EX_TOOLWINDOW=128,
            WS_EX_APPWINDOW=262144,
            WS_EX_LAYERED=0x80000,
            WS_EX_TRANSPARENT=32,
            LWA_COLORKEY=1,
            LWA_ALPHA=2,
            HWND_TOPMOST=-1,
            SWP_NOACTIVATE=16,
        )

    def test_ready_callback_defers_style_changes_to_window_thread(self):
        form = Mock()
        form.Handle.ToInt64.return_value = 123
        form.webview.Handle.ToInt64.return_value = 456
        form.webview.DefaultBackgroundColor = SimpleNamespace(A=0)
        self.host.window = SimpleNamespace(native=form)
        with patch.dict(
            "sys.modules", {"System": SimpleNamespace(Action=lambda fn: fn)}
        ):
            self.api.toolbar_ready()
        form.BeginInvoke.assert_called_once_with(self.host.initialize_window)
        form.Handle.ToInt64.assert_not_called()
        self.assertFalse(self.host.ready)
        gui = Mock()
        gui.GetWindowLong.return_value = 0
        dll = Mock()
        dll.dwmapi.DwmExtendFrameIntoClientArea.return_value = 0
        dll.gdi32.CreateRectRgn.side_effect = [999, 1000]
        dll.user32.SetWindowRgn.return_value = 1
        drawing = Mock()
        drawing.Color.Transparent = SimpleNamespace(A=0)
        drawing.Color.Black = "black"
        with (
            patch(
                "gemini_bridge.desktop_toolbar.dwm_transparency_available",
                return_value=True,
            ),
            patch.dict(
                "sys.modules",
                {
                    "System.Drawing": drawing,
                    "System.Windows.Forms": MagicMock(),
                    "win32gui": gui,
                    "win32con": self._win32_con(),
                },
            ),
            patch("ctypes.windll", dll, create=True),
        ):
            form.BeginInvoke.call_args.args[0]()
        self.assertEqual(form.BackColor, "black")
        drawing.Color.FromArgb.assert_not_called()
        gui.SetWindowLong.assert_called_once_with(123, -20, 0x080800A0)
        gui.SetLayeredWindowAttributes.assert_called_once_with(123, 0, 255, 2)
        self.assertEqual(dll.gdi32.CreateRectRgn.call_count, 2)
        self.assertEqual(dll.user32.SetWindowRgn.call_count, 2)
        self.assertEqual(self.host.webview_hwnd, 456)
        self.assertEqual(self.host.clip_box, (0, 0, 0, 0))
        self.assertTrue(self.host.ready)
        self.assertFalse(self.host.failed)

    def test_unavailable_dwm_transparency_marks_toolbar_failed_for_native_fallback(self):
        form = Mock()
        self.host.window = SimpleNamespace(native=form)
        gui = Mock()
        with (
            patch(
                "gemini_bridge.desktop_toolbar.dwm_transparency_available",
                return_value=False,
            ),
            patch.dict(
                "sys.modules",
                {
                    "win32gui": gui,
                    "win32con": SimpleNamespace(),
                },
            ),
        ):
            self.host.initialize_window()
        self.assertTrue(self.host.failed)
        self.assertFalse(self.host.ready)
        form.Hide.assert_called_once()
        self.host.wake.set.assert_called_once()
        gui.SetWindowLong.assert_not_called()

    def test_dwm_preflight_fails_closed_when_registry_missing_or_env_forced(self):
        dll = Mock()
        dll.dwmapi.DwmIsCompositionEnabled.return_value = 0
        dll.user32.GetSystemMetrics.return_value = 0
        dll.user32.SystemParametersInfoW.return_value = 0
        fake_winreg = SimpleNamespace(
            HKEY_CURRENT_USER=1,
            OpenKey=Mock(side_effect=OSError("missing key")),
            QueryValueEx=Mock(),
        )
        with (
            patch.dict("os.environ", {}, clear=False),
            patch("ctypes.windll", dll, create=True),
            patch.dict("sys.modules", {"winreg": fake_winreg}),
        ):
            import os

            os.environ.pop(NATIVE_ISLAND_ENV, None)
            self.assertFalse(dwm_transparency_available())

        with patch.dict("os.environ", {NATIVE_ISLAND_ENV: "1"}, clear=False):
            self.assertFalse(dwm_transparency_available())

    def test_opaque_webview_background_or_clip_failure_falls_back_to_native(self):
        form = Mock()
        form.Handle.ToInt64.return_value = 123
        form.webview.Handle.ToInt64.return_value = 456
        self.host.window = SimpleNamespace(native=form)
        gui = Mock()
        gui.GetWindowLong.return_value = 0
        dll = Mock()
        dll.dwmapi.DwmExtendFrameIntoClientArea.return_value = 0
        dll.gdi32.CreateRectRgn.side_effect = [999, 1000]
        dll.user32.SetWindowRgn.return_value = 1
        drawing = Mock()
        drawing.Color.Transparent = SimpleNamespace(A=255)
        drawing.Color.Black = "black"
        with (
            patch(
                "gemini_bridge.desktop_toolbar.dwm_transparency_available",
                return_value=True,
            ),
            patch.dict(
                "sys.modules",
                {
                    "System.Drawing": drawing,
                    "System.Windows.Forms": MagicMock(),
                    "win32gui": gui,
                    "win32con": self._win32_con(),
                },
            ),
            patch("ctypes.windll", dll, create=True),
        ):
            self.host.initialize_window()
        self.assertTrue(self.host.failed)
        self.assertFalse(self.host.ready)
        form.Hide.assert_called_once()

        # Reset and verify SetWindowRgn failure on the child WebView2 triggers fallback too.
        self.host = ToolbarHost(self.island, Mock(), Mock())
        self.host.window = SimpleNamespace(native=form)
        form.Hide.reset_mock()
        gui.GetWindowLong.return_value = 0
        drawing.Color.Transparent = SimpleNamespace(A=0)
        dll.gdi32.CreateRectRgn.side_effect = [999, 1000]
        dll.user32.SetWindowRgn.side_effect = [1, 0]
        with (
            patch(
                "gemini_bridge.desktop_toolbar.dwm_transparency_available",
                return_value=True,
            ),
            patch.dict(
                "sys.modules",
                {
                    "System.Drawing": drawing,
                    "System.Windows.Forms": MagicMock(),
                    "win32gui": gui,
                    "win32con": self._win32_con(),
                },
            ),
            patch("ctypes.windll", dll, create=True),
        ):
            self.host.initialize_window()
        self.assertTrue(self.host.failed)
        self.assertFalse(self.host.ready)
        self.assertIsNone(self.host.scene)
        dll.gdi32.DeleteObject.assert_called_once()
        form.Hide.assert_called_once()

    def test_native_island_preference_skips_toolbar_and_persists(self):
        import tempfile
        from gemini_bridge.desktop_island import DesktopIsland
        from gemini_bridge.settings import read_json, write_json

        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            write_json(
                directory / "island.json",
                {"enabled": True, "anchor": [0.5, 0.055], "nativeIsland": True},
            )
            island = DesktopIsland(directory, Mock())
            self.assertTrue(island.native_island)
            island.anchor = (0.4, 0.08)
            island.save()
            saved = read_json(directory / "island.json", {})
            self.assertTrue(saved["nativeIsland"])
            self.assertEqual(saved["anchor"], [0.4, 0.08])

            form = Mock()
            host = ToolbarHost(island, Mock(), Mock())
            host.window = SimpleNamespace(native=form)
            with patch.dict(
                "sys.modules", {"win32gui": Mock(), "win32con": SimpleNamespace()}
            ):
                host.initialize_window()
            self.assertTrue(host.failed)
            self.assertFalse(host.ready)
            form.Hide.assert_called_once()

    def test_send_rounds_fractional_dpi_viewport_for_set_window_pos(self):
        form = Mock(Visible=True)
        form.webview = Mock()
        self.host.ready = True
        self.host.hwnd = 123
        self.host.window = SimpleNamespace(native=form)
        self.host.pointer_timer = Mock()
        self.host._pointer = Mock()
        self.host._apply_clip = Mock()
        gui = Mock()
        with patch.dict(
            "sys.modules",
            {
                "System": SimpleNamespace(Action=lambda fn: fn),
                "win32gui": gui,
                "win32con": self._win32_con(),
            },
        ):
            self.host._send((-162.5, 27.5, 1363.5, 873.5), {"depart": True})
            form.BeginInvoke.call_args.args[0]()
        gui.SetWindowPos.assert_called_once_with(123, -1, -162, 28, 1364, 874, 16)
        self.assertFalse(self.host.failed)

    def test_send_reapplies_clip_on_show_and_recovers_from_cleared_depart_clip(self):
        form = Mock(Visible=False)
        form.webview = Mock()
        self.host.ready = True
        self.host.hwnd = 123
        self.host.clip_box = None
        self.host.interactive = True
        self.host.window = SimpleNamespace(native=form)
        self.host.pointer_timer = Mock()
        self.host._pointer = Mock()
        gui = Mock()
        gui.GetWindowLong.return_value = 0
        dll = Mock()
        dll.gdi32.CreateRectRgn.return_value = 999
        dll.user32.SetWindowRgn.return_value = 1
        with (
            patch.dict(
                "sys.modules",
                {
                    "System": SimpleNamespace(Action=lambda fn: fn),
                    "win32gui": gui,
                    "win32con": self._win32_con(),
                },
            ),
            patch("ctypes.windll", dll, create=True),
        ):
            self.host._send((0, 0, 1200, 800), {"reset": False})
            form.BeginInvoke.call_args.args[0]()
        self.assertEqual(self.host.clip_box, (0, 0, 0, 0))
        self.assertEqual(dll.user32.SetWindowRgn.call_count, 2)
        self.assertFalse(self.host.interactive)
        gui.SetWindowLong.assert_called_once_with(123, -20, 32)
        form.Show.assert_called_once()
        self.host.pointer_timer.Start.assert_called_once()

    def test_pointer_error_restores_click_through(self):
        self.host.ready = True
        self.host.hwnd = 123
        self.host.interactive = True
        gui = Mock()
        gui.GetCursorPos.side_effect = OSError("Access denied")
        gui.GetWindowLong.return_value = 0
        with patch.dict(
            "sys.modules", {"win32gui": gui, "win32con": self._win32_con()}
        ):
            self.host._pointer()
        self.assertFalse(self.host.interactive)
        gui.SetWindowLong.assert_called_once_with(123, -20, 32)

    def test_native_island_hit_is_safe_before_first_native_frame(self):
        from pathlib import Path
        from gemini_bridge.desktop_island import DesktopIsland

        island = DesktopIsland(Path("."), Mock(), demo=True)
        island.geometry = ((100, 100), 1.25)
        self.assertIsNone(island.hit((120, 120)))

    def test_only_the_visible_capsule_accepts_input(self):
        self.host.ready = True
        self.host._send = Mock()
        self.host.clip_capsule = Mock()
        self.island.taskbar_dot = lambda: (250, 1000)
        self.island.anchor = (0.5, 0.055)
        self.island.rect = (-800, 40, 800, 940)
        self.host.follow(self.island.rect, 2, None, 0, True)
        self.host.follow(self.island.rect, 2, None, 0, True)
        self.host._send.assert_called_once()
        self.api.toolbar_bounds(self.host.serial, 300, 25, 200, 36, 317)
        rect, home = self.host.frame
        self.assertTrue(home)
        self.assertEqual(rect, (-200, 90, 400, 72))
        self.assertEqual(self.island.dot_center, (-166, 126))
        self.host.clip_capsule.assert_called_once_with(
            self.host.serial, (592, 42, 1008, 130)
        )
        self.assertTrue(capsule_contains(rect, (0, 126)))
        self.assertFalse(capsule_contains(rect, (-199, 91)))
        self.assertFalse(capsule_contains(rect, (0, 500)))
        self.host.hide(True)
        self.assertTrue(self.host._send.call_args.args[1]["depart"])
        self.api.toolbar_bounds(self.host.serial - 1, 300, 25, 200, 36, 317)
        self.assertIsNone(self.host.frame)

    def test_switch_monitor_and_restore_during_minimize_discard_stale_bounds(self):
        self.host.ready = True
        self.host._send = Mock()
        self.host.clip_capsule = Mock()
        self.island.taskbar_dot = lambda: (-120, -100)
        self.island.anchor = (0.5, 0.055)
        self.island.rect = (200, 50, 1400, 950)
        self.host.follow(self.island.rect, 1.25, (820, True), 800, True)
        self.assertEqual(self.host.viewport, (200, 50, 1200, 900))
        self.api.toolbar_bounds(self.host.serial, 160, 656, 640, 36, 180)
        self.assertEqual(self.host.frame[0], (400, 870, 800, 45))
        self.host.hide(True)
        self.assertEqual(self.host._send.call_args.args[1]["offsetX"], 256)
        previous = self.host.serial
        self.island.rect = (-1600, -100, 0, 900)
        self.host.follow(self.island.rect, 2, None, 0, True)
        self.assertTrue(self.host._send.call_args.args[1]["reset"])
        self.api.toolbar_bounds(previous, 160, 656, 640, 36, 180)
        self.assertIsNone(self.host.frame)
        self.api.toolbar_bounds(self.host.serial, 300, 25, 200, 36, 317)
        self.assertEqual(self.host.frame[0], (-1000, -50, 400, 72))

    def test_toolbar_routes_only_known_tabs_to_one_drawer(self):
        for tab, expected in [
            ("setup", "setup"),
            ("records", "activity"),
            ("settings", "settings"),
            ("notes", "notes"),
            ("approval:123", "approval:123"),
        ]:
            self.api.open_tab(tab)
            self.island.show_console.assert_called_once_with(
                tab=expected, anchor=(100, 150, 620, 187)
            )
            self.island.show_console.reset_mock()
        self.api.open_tab("unknown")
        self.island.show_console.assert_not_called()
        with self.assertRaises(ValueError):
            self.api.dispatch(dict(op="approvals.decide"))

    def test_dashboard_never_inherits_a_different_clients_chat(self):
        self.host.chat = ((42, 3), "/app/chat")
        self.host.api._dispatch.side_effect = lambda request: dict(ok=True, data={})
        request = dict(v=1, op="dashboard.get")
        self.assertEqual(
            self.api.dispatch(request)["data"]["desktopChatPath"], "/app/chat"
        )
        self.island.visible_client = (43, 4)
        self.assertIsNone(self.api.dispatch(request)["data"]["desktopChatPath"])
        self.host.api._dispatch.assert_called_with(request)

    def test_hidden_or_changed_client_never_receives_activation(self):
        with patch("gemini_bridge.desktop_connector.set_connector") as change:
            self.island.checked = (43, 4)
            self.assertFalse(self.api.set_connector("Bridge", True, "cid")["available"])
            self.island.checked = self.island.visible_client
            self.host.frame = None
            self.assertFalse(self.api.set_connector("Bridge", True, "cid")["available"])
            change.assert_not_called()

    def test_home_draft_binds_only_after_matching_sent_turn(self):
        with (
            patch(
                "gemini_bridge.desktop_connector.set_connector",
                return_value=dict(active=True, available=True, chatPath="/app"),
            ),
            patch("gemini_bridge.desktop_connector.fill_ticket") as fill,
            patch("gemini_bridge.desktop_connector.connector_state") as read,
            patch("gemini_bridge.desktop_connector.has_ticket") as sent,
        ):

            def insert(hwnd, name, path, get_text):
                self.assertEqual((hwnd, name, path), (42, "Bridge", "/app"))
                self.assertEqual(get_text(), "会话编号：example\n\n")
                return True

            fill.side_effect = insert
            result = self.api.set_connector("Bridge", True, "cid")
            self.assertTrue(result["ticketFilled"])
            self.assertNotIn("example", repr(result))
            self.assertTrue(
                self.host.api.dispatch.call_args.args[0]["path"].startswith("draft:")
            )
            sent.return_value = False
            read.side_effect = lambda *_: dict(
                active=False, available=True, chatPath="/app/chat"
            )
            self.assertFalse(self.api.connector_state("Bridge", "cid")["sent"])
            self.assertTrue(self.host.api.dispatch.call_args.args[0]["lookupOnly"])
            sent.return_value = True
            self.assertTrue(self.api.connector_state("Bridge", "cid")["sent"])
            self.assertEqual(
                self.host.api.dispatch.call_args.args[0]["draftToken"], "example"
            )
            self.assertEqual(self.host.pending, {})

    def test_failed_input_check_does_not_issue_ticket(self):
        with (
            patch(
                "gemini_bridge.desktop_connector.set_connector",
                return_value=dict(active=True, chatPath="/app/chat"),
            ),
            patch(
                "gemini_bridge.desktop_connector.fill_ticket",
                side_effect=ValueError("Draft changed"),
            ),
        ):
            self.assertEqual(
                self.api.set_connector("Bridge", True, "cid")["ticketError"],
                "Draft changed",
            )
            self.assertEqual(self.host.api.dispatch.call_count, 1)
            self.assertEqual(
                self.host.api.dispatch.call_args.args[0]["op"], "dashboard.get"
            )

    def test_drawer_fit_sets_dwm_signature_and_handles_cursor_pos_error(self):
        import ctypes
        from gemini_bridge.desktop_drawer import DrawerHost

        drawer = DrawerHost(Mock())
        drawer.hwnd = 321
        drawer.owner = "menu"
        drawer.anchor = None
        drawer._on_ui = lambda fn: fn()

        gui = Mock()
        gui.FindWindow.return_value = 0
        gui.GetCursorPos.side_effect = OSError("Access denied")
        api = Mock()
        api.MonitorFromPoint.return_value = 1
        api.GetMonitorInfo.return_value = {"Work": (0, 0, 1920, 1080)}
        con = SimpleNamespace(
            MONITOR_DEFAULTTONEAREST=2, HWND_TOPMOST=-1, SWP_NOACTIVATE=16
        )
        dll = Mock()
        dll.user32.GetDpiForWindow.return_value = 96
        dll.dwmapi.DwmSetWindowAttribute.return_value = 0

        with (
            patch.dict(
                "sys.modules",
                {"win32api": api, "win32con": con, "win32gui": gui},
            ),
            patch("ctypes.windll", dll, create=True),
        ):
            drawer.fit(320)

        self.assertEqual(drawer.anchor, (0, 0, 0, 0))
        gui.SetWindowPos.assert_called_once()
        self.assertEqual(
            dll.dwmapi.DwmSetWindowAttribute.argtypes,
            (ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint),
        )
        self.assertEqual(dll.dwmapi.DwmSetWindowAttribute.restype, ctypes.c_long)
        dll.dwmapi.DwmSetWindowAttribute.assert_called_once()

    def test_initialize_window_disables_system_backdrop_and_detaches_theme_handler(self):
        import ctypes
        from gemini_bridge.desktop_toolbar import (
            DWMWA_SYSTEMBACKDROP_TYPE,
            DWMSBT_NONE,
        )

        class _Event:
            def __init__(self):
                self.removed = []

            def __isub__(self, handler):
                self.removed.append(handler)
                return self

        form = Mock()
        handler = Mock()
        form.on_system_theme_changed = handler
        form.Handle.ToInt64.return_value = 123
        form.webview.Handle.ToInt64.return_value = 456
        form.webview.DefaultBackgroundColor = SimpleNamespace(A=0)
        self.host.window = SimpleNamespace(native=form)

        events = _Event()
        win32_mod = SimpleNamespace(
            SystemEvents=SimpleNamespace(UserPreferenceChanged=events)
        )
        gui = Mock()
        gui.GetWindowLong.return_value = 0
        captured = {}

        def fake_dwm_set(hwnd, attr, value_ptr, size):
            captured["hwnd"] = hwnd.value
            captured["attr"] = attr
            captured["value"] = ctypes.cast(
                value_ptr, ctypes.POINTER(ctypes.c_int)
            ).contents.value
            captured["size"] = size
            return 0

        dll = Mock()
        dll.dwmapi.DwmExtendFrameIntoClientArea.return_value = 0
        dll.dwmapi.DwmSetWindowAttribute.side_effect = fake_dwm_set
        dll.gdi32.CreateRectRgn.side_effect = [999, 1000]
        dll.user32.SetWindowRgn.return_value = 1
        drawing = Mock()
        drawing.Color.Transparent = SimpleNamespace(A=0)
        drawing.Color.Black = "black"

        with (
            patch(
                "gemini_bridge.desktop_toolbar.dwm_transparency_available",
                return_value=True,
            ),
            patch.dict(
                "sys.modules",
                {
                    "Microsoft.Win32": win32_mod,
                    "System.Drawing": drawing,
                    "System.Windows.Forms": MagicMock(),
                    "win32gui": gui,
                    "win32con": self._win32_con(),
                },
            ),
            patch("ctypes.windll", dll, create=True),
        ):
            self.host.initialize_window()

        self.assertTrue(self.host.ready)
        self.assertFalse(self.host.failed)
        self.assertEqual(events.removed, [handler])
        self.assertEqual(
            dll.dwmapi.DwmSetWindowAttribute.argtypes,
            (ctypes.c_void_p, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint),
        )
        self.assertEqual(dll.dwmapi.DwmSetWindowAttribute.restype, ctypes.c_long)
        self.assertEqual(captured["hwnd"], 123)
        self.assertEqual(captured["attr"], DWMWA_SYSTEMBACKDROP_TYPE)
        self.assertEqual(captured["value"], DWMSBT_NONE)
        self.assertEqual(captured["size"], ctypes.sizeof(ctypes.c_int))

    def test_disable_system_backdrop_ignores_oserror_and_reapplies_on_show(self):
        from gemini_bridge.desktop_toolbar import _disable_system_backdrop

        dll_err = Mock()
        dll_err.dwmapi.DwmSetWindowAttribute.side_effect = OSError("not supported")
        with patch("ctypes.windll", dll_err, create=True):
            _disable_system_backdrop(123)

        form = Mock(Visible=False)
        form.webview = Mock()
        self.host.ready = True
        self.host.hwnd = 123
        self.host.clip_box = (0, 0, 0, 0)
        self.host.window = SimpleNamespace(native=form)
        self.host.pointer_timer = Mock()
        self.host._pointer = Mock()
        gui = Mock()
        gui.GetWindowLong.return_value = 0
        dll = Mock()
        dll.dwmapi.DwmSetWindowAttribute.return_value = 0
        dll.gdi32.CreateRectRgn.return_value = 999
        dll.user32.SetWindowRgn.return_value = 1
        with (
            patch.dict(
                "sys.modules",
                {
                    "System": SimpleNamespace(Action=lambda fn: fn),
                    "win32gui": gui,
                    "win32con": self._win32_con(),
                },
            ),
            patch("ctypes.windll", dll, create=True),
        ):
            self.host._send((0, 0, 1200, 800), {"reset": False})
            form.BeginInvoke.call_args.args[0]()

        dll.dwmapi.DwmSetWindowAttribute.assert_called_once()
        form.Show.assert_called_once()
