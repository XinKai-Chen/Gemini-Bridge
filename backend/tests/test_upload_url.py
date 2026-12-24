import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from starlette.applications import Starlette
from starlette.routing import Route
from starlette.testclient import TestClient

from gemini_bridge.files import add_file_tools, make_upload_handler


class _FakeMCP:
    def __init__(self):
        self.tools = {}
    def tool(self, **kw):
        def dec(fn):
            self.tools[fn.__name__] = fn
            return fn
        return dec


class UploadUrlTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        if os.name == "nt":
            self.enterContext(patch.object(Path, "home", return_value=root / "_fake_home"))
            self.enterContext(patch.dict(os.environ, {"LOCALAPPDATA": str(root / "_local"), "APPDATA": str(root / "_roaming")}))
        self.project = root / "project"
        self.project.mkdir()
        self.state = root / "state"
        self.state.mkdir()

    def test_create_upload_url_includes_put_and_post_examples(self):
        mcp = _FakeMCP()
        add_file_tools(mcp, self.project, self.state, upload_issuer="https://bridge.example.test", create_upload_ticket=lambda *a: "tok123")
        res = mcp.tools["create_upload_url"](str(self.project / "out.bin"), overwrite=True, ttl_seconds=300)
        self.assertEqual(res["upload_url"], "https://bridge.example.test/upload/tok123")
        self.assertEqual(res["method"], "PUT")
        self.assertTrue(any("POST" in x for x in res["also_accepts"]))
        self.assertIn("-T", res["example_curl"])
        self.assertIn("-X POST", res["example_curl_post"])
        self.assertIn("-T ", res["example_curl_post"])
        self.assertIn("application/octet-stream", res["example_curl_post"])
        self.assertIn(res["upload_url"], res["example_curl_post"])

    def test_upload_handler_raw_post_multipart_and_put(self):
        tickets = {}
        def mk(name, overwrite=False, custom_path=None):
            tok = f"tok_{len(tickets)}_{name}"
            tickets[tok] = {"path": str(custom_path or (self.project / name).resolve()), "overwrite": overwrite}
            return tok
        app = Starlette(routes=[Route("/upload/{ticket}", make_upload_handler(lambda t: tickets.pop(t, None), max_upload_bytes=16, get_path=lambda p: Path(p).resolve()), methods=["PUT", "POST"])])
        client = TestClient(app)
        t1 = mk("raw.bin")
        self.assertEqual(client.post(f"/upload/{t1}", content=b"raw-post", headers={"Content-Type": "application/octet-stream"}).status_code, 200)
        self.assertEqual((self.project / "raw.bin").read_bytes(), b"raw-post")
        self.assertEqual(client.post(f"/upload/{t1}", content=b"reuse").status_code, 404)
        t2 = mk("mp.bin")
        self.assertEqual(client.post(f"/upload/{t2}", files={"file": ("mp.bin", b"mp-post", "application/octet-stream")}).status_code, 200)
        self.assertEqual((self.project / "mp.bin").read_bytes(), b"mp-post")
        t3 = mk("put.bin")
        self.assertEqual(client.put(f"/upload/{t3}", content=b"put-ok").status_code, 200)
        self.assertEqual((self.project / "put.bin").read_bytes(), b"put-ok")
        t4 = mk("put.bin", overwrite=False)
        self.assertEqual(client.post(f"/upload/{t4}", content=b"conflict").status_code, 409)
        t5 = mk("put.bin", overwrite=True)
        self.assertEqual(client.post(f"/upload/{t5}", content=b"overwritten").status_code, 200)
        self.assertEqual((self.project / "put.bin").read_bytes(), b"overwritten")
        mp_body = b'--xyz\r\nContent-Disposition: form-data; name="note"\r\n\r\nhi\r\n--xyz--\r\n'
        self.assertEqual(client.post(f"/upload/{mk('bad.bin')}", content=mp_body, headers={"Content-Type": "multipart/form-data; boundary=xyz"}).status_code, 400)
        self.assertEqual(client.post(f"/upload/{mk('big.bin')}", content=b"x" * 32).status_code, 413)
        self.assertFalse((self.project / "big.bin").exists())
        self.assertEqual(client.post(f"/upload/{mk('mm.bin', custom_path=str(self.project / '..' / self.project.name / 'mm.bin'))}", content=b"no").status_code, 403)
