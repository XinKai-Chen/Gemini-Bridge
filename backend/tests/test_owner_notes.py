import asyncio
import base64
import json
from itertools import count
import os
from contextlib import redirect_stdout
from io import StringIO
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

import httpx
import jsonschema

from gemini_bridge.cli import main as cli
from gemini_bridge.control_store import Problem, Store
from gemini_bridge.i18n import save_ui_lang_pref
from gemini_bridge.native_host import dispatch
from gemini_bridge.owner_auth import OwnerAuth, secret_connection_id
from gemini_bridge.service import build_app


class OwnerNotesTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        if os.name == "nt":
            for sub in ("_fake_home", "_local", "_roaming"):
                (root / sub).mkdir(exist_ok=True)
            self.enterContext(patch.object(Path, "home", return_value=root / "_fake_home"))
            self.enterContext(patch.dict(os.environ, {
                "LOCALAPPDATA": str(root / "_local"),
                "APPDATA": str(root / "_roaming"),
            }))
        self.state = root / "state"
        self.state.mkdir()
        self.store = Store(self.state / "control.sqlite3")

    def test_session_and_broadcast_each_deliver_once(self):
        self.store.sync_links("", {"A": "Demo", "B": "Other"})
        a, b = (self.store.chat_ticket("", "A", "/app/" + suffix)["sessionToken"] for suffix in ("a", "b"))
        shared = self.store.enqueue_note("广播", cid="A", scope="global")
        target = self.store.enqueue_note("只给 b", cid="A", session_path="/app/b", mode="steer")
        report = self.store.enqueue_note("未指定目标", sender="codex")
        self.assertEqual((report["scope"], report["sessionPath"]), ("unassigned", None))
        with ThreadPoolExecutor(2) as pool:
            batches = list(pool.map(lambda _: self.store.claim_pending_notes("A", "read_file", a), range(2)))
        self.assertEqual(sorted(map(len, batches)), [0, 1])
        self.assertEqual((batches[0] or batches[1])[0]["id"], shared["id"])
        with self.store.tx() as db:
            self.assertFalse(self.store.pending_steer(db, "A", time.time(), a))
            self.assertTrue(self.store.pending_steer(db, "A", time.time(), b))
        self.assertEqual([n["id"] for n in self.store.claim_pending_notes("A", "read_file", b)],
                         [shared["id"], target["id"]])
        self.assertEqual(self.store.claim_pending_notes("B", "read_file", b), [])
        self.assertEqual(self.store.claim_pending_notes("A", "read_file", b), [])
        self.assertNotIn(b, json.dumps(self.store.list_notes()))

    def test_existing_unaddressed_notes_remain_on_dashboard(self):
        path = self.state / "legacy.sqlite3"
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("""CREATE TABLE owner_notes (
                id TEXT PRIMARY KEY, cid TEXT NOT NULL, text TEXT NOT NULL, mode TEXT NOT NULL,
                status TEXT NOT NULL, created_at REAL NOT NULL, delivered_at REAL, delivered_tool TEXT)""")
            db.execute("INSERT INTO owner_notes VALUES ('old','*','旧留言','note','queued',?,NULL,NULL)", (time.time(),))
        with ThreadPoolExecutor(2) as pool:
            first, second = pool.map(Store, (path, path))
        old, = first.list_notes()
        self.assertEqual((old["id"], old["text"], old["from"]), ("old", "旧留言", "owner"))
        self.assertEqual(second.claim_pending_notes("A", "read_file"), [])
        self.assertEqual((old["scope"], old["status"]), ("unassigned", "unassigned"))

    def test_concurrent_store_and_owner_auth_wal_init_stress(self):
        for round_idx in range(15):
            store_path = self.state / f"concurrent-store-{round_idx}.sqlite3"
            with closing(sqlite3.connect(store_path)) as db, db:
                db.execute("CREATE TABLE IF NOT EXISTS dummy(id INTEGER PRIMARY KEY)")
            with ThreadPoolExecutor(4) as pool:
                stores = list(pool.map(lambda _: Store(store_path), range(4)))
            with stores[0].read_tx() as db:
                self.assertEqual(db.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")

            auth_path = self.state / f"concurrent-auth-{round_idx}.sqlite3"
            with closing(sqlite3.connect(auth_path)) as db, db:
                db.execute("CREATE TABLE IF NOT EXISTS dummy(id INTEGER PRIMARY KEY)")
            with ThreadPoolExecutor(4) as pool:
                auths = list(pool.map(
                    lambda _: OwnerAuth(auth_path, "https://stress.example", "fixture"),
                    range(4),
                ))
            with auths[0].tx() as db:
                self.assertEqual(db.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")

    def test_cancel_and_expire(self):
        with patch("gemini_bridge.control_store.time.time", return_value=10):
            old = self.store.enqueue_note("过期", mode="steer", scope="global")
        note = self.store.enqueue_note("撤回")
        self.assertEqual(self.store.cancel_note(note["id"])["status"], "cancelled")
        self.assertIsNone(self.store.cancel_note(note["id"]))
        self.assertEqual(self.store.claim_pending_notes("A", "write_file"), [])
        expired = self.store.list_notes()[-1]
        self.assertEqual((expired["id"], expired["status"]), (old["id"], "expired"))

    def test_draft_rename_and_cancel_partially_delivered_broadcast(self):
        origin, cid = "", "A"
        self.store.sync_links(origin, {cid: "Gemini"})
        draft = "draft:00000000-0000-4000-8000-000000000001"
        token = self.store.chat_ticket(origin, cid, draft)["sessionToken"]
        self.store.enqueue_note("draft note", cid=cid, session_path=draft)
        self.store.chat_ticket(origin, cid, "/app/renamed", draft_token=token)
        self.assertEqual(self.store.list_notes()[0]["sessionPath"], "/app/renamed")
        other = self.store.chat_ticket(origin, cid, "/app/b")["sessionToken"]
        broadcast = self.store.enqueue_note("all", cid=cid, scope="global")
        self.assertEqual(len(self.store.claim_pending_notes(cid, "read_file", token)), 2)
        self.assertEqual(self.store.cancel_note(broadcast["id"])["status"], "cancelled")
        self.assertEqual(self.store.claim_pending_notes(cid, "read_file", other), [])

    def test_binding_is_atomic_scoped_and_expires(self):
        store = Store(self.store.path, note_instance="alpha")
        other = Store(self.store.path, note_instance="beta")
        store.sync_links("alpha", {"cid": "one"})
        other.sync_links("beta", {"another": "two"})
        token = store.chat_ticket("alpha", "cid", "/app/A")["sessionToken"]
        with self.assertRaises(Problem):
            other.enqueue_note("wrong service", cid="cid", session_path="/app/A")
        with self.assertRaises(Problem):
            store.enqueue_note("unknown chat", cid="cid", session_path="/app/B")
        key = store.issue_reply("cid", token, "codex")
        self.assertEqual(other.receive_reply(key, "wrong instance")["scope"], "unassigned")
        with ThreadPoolExecutor(2) as pool:
            responses = list(pool.map(lambda _: store.receive_reply(key, "A 完成", "owner"), range(2)))
        self.assertEqual(responses[0]["id"], responses[1]["id"])
        self.assertEqual(responses[0]["from"], "codex")
        self.assertEqual(store.claim_pending_notes("cid", "read_file"), [])
        self.assertEqual(len(store.claim_pending_notes("cid", "read_file", token)), 1)
        with patch("gemini_bridge.note_routing.time.time", return_value=1):
            expired = store.issue_reply("cid", token, "codex")
        for unknown in (expired, None, "unknown"):
            self.assertEqual(store.receive_reply(unknown, "no current chat", "test")["scope"], "unassigned")
        revoked = store.issue_reply("cid", token, "codex")
        store.sync_links("alpha", {})
        self.assertEqual(store.receive_reply(revoked, "revoked")["scope"], "unassigned")
        self.assertEqual(store.claim_pending_notes("cid", "read_file", token), [])

    def test_native_dashboard_and_mcp_delivery(self):
        save_ui_lang_pref(self.state, "zh-CN")
        origin, secret = "https://notes.example", "owner-notes-test"
        project = self.state.parent / "demo"
        project.mkdir()
        (self.state / "projects.json").write_text(json.dumps({
            "default": "demo", "projects": {"demo": {"root": str(project), "tasks": {}, "instructions": []}},
        }))
        app = build_app(self.state, 48765, origin, nonce="fixture", plugins=[],
                        auth_mode="secret-url", secret_token=secret)

        def native(op, **fields):
            with patch("gemini_bridge.native_host.health", return_value=(origin, {})):
                reply = dispatch({"v": 1, "op": op, **fields}, self.state)
            self.assertTrue(reply["ok"], reply)
            return reply["data"]

        policy = dict(connectionId=secret_connection_id(secret), read="allow", write="ask",
                      command="allow", delete="deny", push="deny", power="deny", tasks={}, plugins={})
        native("policy.save", projectId="demo", policy=policy, revision=0)

        async def exercise():
            async with app.router.lifespan_context(app), httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=origin,
                headers={"Accept": "application/json, text/event-stream"},
            ) as client:
                request_ids = count(1)

                async def request(method, **params):
                    response = await client.post("/mcp/" + secret, json={
                        "jsonrpc": "2.0", "id": next(request_ids), "method": method, "params": params,
                    })
                    return response.json()["result"]

                async def call(name, **arguments):
                    result = await request("tools/call", name=name, arguments={**arguments, "session_token": ticket})
                    self.assertFalse(result["isError"], result)
                    return result

                cid = policy["connectionId"]
                ticket = native("session.ticket", cid=cid, path="/app/A")["sessionToken"]
                queued = native("notes.enqueue", text="先看目录", cid=cid, sessionPath="/app/A")["note"]
                self.assertEqual(queued["from"], "owner")
                report = native("notes.enqueue", text="[Codex 完成] 检查通过",
                                cid=cid, **{"from": "codex"})["note"]
                self.assertEqual((report["from"], report["mode"]), ("codex", "note"))
                self.assertEqual(native("dashboard.get")["ownerNotes"], [report, queued])
                result = await call("list_directory", path=".")
                self.assertEqual([(n["id"], n["from"]) for n in result["structuredContent"]["_owner_messages"]],
                                 [(queued["id"], "owner")])
                last_report, delivered = native("dashboard.get")["ownerNotes"]
                self.assertEqual((last_report["id"], last_report["from"], last_report["status"]),
                                 (report["id"], "codex", "unassigned"))
                self.assertEqual((queued["status"], delivered["status"], delivered["deliveredTool"]),
                                 ("queued", "delivered", "list_directory"))
                self.assertIsNotNone(delivered["deliveredAt"])
                cancelled = native("notes.enqueue", text="撤销")["note"]
                self.assertEqual(native("notes.cancel", id=cancelled["id"])["note"]["status"], "cancelled")

                (project / "small.gif").write_bytes(base64.b64decode(
                    "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="))
                native("notes.enqueue", text="保留原图", cid=cid, sessionPath="/app/A", **{"from": "codex"})
                result = await call("read_image", path="small.gif", delivery="mcp_native")
                self.assertIn("image", [block["type"] for block in result["content"][:-1]])
                image_note, = json.loads(result["content"][-1]["text"])["_owner_messages"]
                self.assertEqual((image_note["text"], image_note["from"]), ("保留原图", "codex"))

                tools = {tool["name"]: tool for tool in (await request("tools/list"))["tools"]}
                for name, args in [("write_file", dict(path="stop.txt", content="no")),
                                   ("run_command", dict(command="echo no > stop.txt"))]:
                    native("notes.enqueue", text="补充", scope="global")
                    native("notes.enqueue", text="换方向", cid=cid, sessionPath="/app/A", mode="steer")
                    data = (await call(name, **args))["structuredContent"]
                    self.assertTrue(data["interrupted_by_owner"])
                    self.assertEqual([n["mode"] for n in data["_owner_messages"]], ["note", "steer"])
                    jsonschema.validate(data, tools[name]["outputSchema"])
                self.assertFalse((project / "stop.txt").exists())
                self.assertEqual(native("dashboard.get")["pendingCount"], 0)

                # Two chats dispatch concurrently through the same authenticated MCP connection.
                ticket_b = native("session.ticket", cid=cid, path="/app/B")["sessionToken"]

                async def call_as(chat_token, command):
                    reply = await request("tools/call", name="run_command",
                                          arguments={"session_token": chat_token, "command": command})
                    self.assertFalse(reply["isError"], reply)
                    return reply["structuredContent"]

                def send_reply(key, message):
                    with patch("gemini_bridge.native_host.health", return_value=(origin, {})), redirect_stdout(StringIO()) as out:
                        cli(["reply", "--state-dir", str(self.state), "--from", "codex", key, message])
                    return json.loads(out.getvalue())

                env_cmd = ('Write-Output $env:GEMINI_BRIDGE_REPLY_ID' if os.name == "nt"
                           else 'printf %s "$GEMINI_BRIDGE_REPLY_ID"')
                one, two = await asyncio.gather(call_as(ticket, env_cmd), call_as(ticket_b, env_cmd))
                key_a, key_b = (r["stdout_tail"].strip() for r in (one, two))
                self.assertTrue(key_a and key_b and key_a != key_b)
                self.assertNotIn(ticket, key_a)
                self.assertEqual(send_reply(key_b, "完成 B")["sessionPath"], "/app/B")
                self.assertEqual(send_reply(key_a, "完成 A")["sessionPath"], "/app/A")
                for chat_token, msg in ((ticket_b, "完成 B"), (ticket, "完成 A")):
                    response = await request("tools/call", name="list_directory",
                                             arguments={"session_token": chat_token, "path": "."})
                    self.assertEqual([n["text"] for n in response["structuredContent"]["_owner_messages"]], [msg])

                # A steer wakes only the addressed status poll and does not stop the job.
                cmd = "Start-Sleep -Seconds 15" if os.name == "nt" else "sleep 15"
                job = (await call("run_command", command=cmd, background=True))["structuredContent"]
                job_id = job["job_id"]
                poll = asyncio.create_task(call("command_status", job_id=job_id, wait_seconds=35))
                async with asyncio.timeout(3):
                    while not any(c["action"] == "command_status" for c in native("dashboard.get")["activeCalls"]):
                        await asyncio.sleep(.05)
                native("notes.enqueue", text="只给 B", cid=cid, sessionPath="/app/B", mode="steer")
                await asyncio.sleep(.4)
                self.assertFalse(poll.done())
                native("notes.enqueue", text="换方向", cid=cid, sessionPath="/app/A", mode="steer")
                status = (await asyncio.wait_for(poll, 3))["structuredContent"]
                self.assertEqual(status["state"], "running")
                self.assertEqual([n["text"] for n in status["_owner_messages"]], ["换方向"])
                self.assertNotIn("_owner_messages", (await call("command_status", job_id=job_id))["structuredContent"])
                self.assertEqual((await call("stop_command", job_id=job_id))["structuredContent"]["state"], "cancelled")
                other = await request("tools/call", name="list_directory",
                                      arguments={"session_token": ticket_b, "path": "."})
                self.assertEqual([n["text"] for n in other["structuredContent"]["_owner_messages"]], ["只给 B"])

                # The worker mints a binding on approved execution, tied to the original chat.
                native("session.mode", cid=cid, path="/app/B", mode="ask")
                waiting = await call_as(ticket_b, env_cmd)
                items = native("approvals.list")["items"]
                self.assertIn("环境变量", next(r["impact"] for r in items if r["id"] == waiting["id"]))
                store = Store(self.state / "control.sqlite3", note_instance=origin)
                with store.tx() as db:
                    before = db.execute("SELECT count(*) FROM reply_bindings").fetchone()[0]
                rejected = await call_as(ticket_b, "python3 -c \"print('noop')\"")
                item = next(r for r in native("approvals.list")["items"] if r["id"] == rejected["id"])
                self.assertIn("环境变量", item["impact"])
                self.assertEqual(item["command"], "python3 -c \"print('noop')\"")
                native("approvals.decide", id=rejected["id"], decision="deny")
                with store.tx() as db:
                    self.assertEqual(before, db.execute("SELECT count(*) FROM reply_bindings").fetchone()[0])
                native("approvals.decide", id=waiting["id"], decision="allow_once")
                async with asyncio.timeout(5):
                    while True:
                        done = await request("tools/call", name="approval_status",
                                             arguments={"session_token": ticket_b, "id": waiting["id"]})
                        status = done["structuredContent"]
                        if status["status"] == "succeeded":
                            break
                        await asyncio.sleep(.05)
                self.assertEqual(send_reply(status["result"]["stdout_tail"].strip(), "审批后完成")["sessionPath"], "/app/B")
                self.assertNotIn("_owner_messages", json.dumps(await call("list_directory", path=".")))
                self.assertEqual([r["text"] for r in store.claim_pending_notes(cid, "read_file", ticket_b)], ["审批后完成"])

                # A steer arriving after submission must also stop the approval worker.
                receipt = (await call("write_file", path="later.txt", content="no"))["structuredContent"]
                native("notes.enqueue", text="先停一下", scope="global", mode="steer")
                native("approvals.decide", id=receipt["id"], decision="allow_once")
                async with asyncio.timeout(5):
                    while not any(item["status"] == "interrupted" and item["action"] == "write_file"
                                  and item["approvalId"] == receipt["id"] for item in native("activity.list", cursor=None)["items"]):
                        await asyncio.sleep(0.05)
                data = (await call("approval_status", id=receipt["id"]))["structuredContent"]
                self.assertTrue(data["interrupted_by_owner"])
                self.assertEqual(data["_owner_messages"][0]["text"], "先停一下")
                self.assertFalse((project / "later.txt").exists())

        asyncio.run(exercise())
