"""Local owner control plane. SQLite write transactions arbitrate every approval decision."""

import json
import re
import secrets
import sqlite3
import time
import unicodedata
import uuid
from contextlib import closing, contextmanager
from pathlib import Path

from .command_policy import command_allow_options, command_prefix, valid_prefixes
from .i18n import load_ui_lang_pref, resolve_lang, t
from .note_routing import NoteRouting, Problem, stamp

MODES = {"allow", "ask", "deny"}
SESSION_MODES = {"inherit", "readonly", "ask", "disabled"}
# The personal Agent is a permanent conversation, not an /app/<id> or a new-chat draft.
CHAT_PATH = re.compile(r"/(?:u/\d+/)?(?:app/(?P<chat_id>[\w-]{1,160})|agent)")
KEYS = {"read", "write", "delete", "push", "power"}
TTL = 600


def client_connected(directory, instance):
    if not instance:
        return False
    try:
        uri = (Path(directory) / "control.sqlite3").resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=0.1)) as db:
            return db.execute("SELECT 1 FROM connected_links WHERE instance=? LIMIT 1", (instance,)).fetchone() is not None
    except (OSError, sqlite3.Error):
        return False


def pending_connection_names(directory, instance) -> dict[str, str]:
    """Poll without initializing a database or taking the control-plane write lock."""
    if not instance:
        return {}
    try:
        uri = (Path(directory) / "control.sqlite3").resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=0.1)) as db:
            return dict(db.execute(
                "SELECT c.id,c.label FROM connected_links l JOIN connections c ON c.id=l.cid "
                "LEFT JOIN connection_names n ON n.cid=c.id "
                "WHERE l.instance=? AND n.cid IS NULL ORDER BY l.link_order", (instance,),
            ))
    except (OSError, sqlite3.OperationalError):
        # Startup, schema migration, or a busy database. Retry on the next poll.
        return {}


SESSION_LINKS = (
    " FROM session_names n JOIN chat_sessions s ON s.token=n.token "
    "JOIN connected_links l ON l.cid=s.cid JOIN connection_display c ON c.id=s.cid "
    "WHERE l.instance=? AND s.chat_path NOT LIKE 'draft:%' "
)


def pending_session_names(directory, instance):
    if not instance:
        return {}
    try:
        uri = (Path(directory) / "control.sqlite3").resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=0.1)) as db:
            return dict(db.execute(
                "SELECT n.id,c.label" + SESSION_LINKS + "AND n.name IS NULL ORDER BY n.id", (instance,)
            ))
    except (OSError, sqlite3.OperationalError):
        return {}


def _name_key(name):
    return unicodedata.normalize("NFKC", name.strip()).casefold()


def _is_sqlite_busy(exc: sqlite3.OperationalError) -> bool:
    msg = str(exc).lower()
    return "locked" in msg or "busy" in msg


def _ensure_wal_mode(path, *, retries: int = 25) -> None:
    """Switch SQLite DB to WAL mode safely under concurrent initialization."""
    for attempt in range(retries):
        try:
            with closing(sqlite3.connect(path, timeout=5, isolation_level=None)) as db:
                db.execute("PRAGMA busy_timeout=5000")
                mode = db.execute("PRAGMA journal_mode").fetchone()
                if not mode or str(mode[0]).lower() != "wal":
                    db.execute("PRAGMA journal_mode=WAL")
                db.execute("PRAGMA synchronous=NORMAL")
            return
        except sqlite3.OperationalError as exc:
            if not _is_sqlite_busy(exc) or attempt + 1 >= retries:
                raise
            time.sleep(min(0.01 * (attempt + 1), 0.1))


class Store(NoteRouting):
    def __init__(self, path, *, note_instance=""):
        self.note_instance = note_instance
        self.path = path
        self.directory = Path(path).parent
        _ensure_wal_mode(self.path)
        for attempt in range(25):
            try:
                self._init_schema()
                break
            except sqlite3.OperationalError as exc:
                if not _is_sqlite_busy(exc) or attempt + 1 >= 25:
                    raise
                time.sleep(min(0.01 * (attempt + 1), 0.1))

    def _init_schema(self):
        ddl = (
            "CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY,label TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS catalogs(instance TEXT PRIMARY KEY,data TEXT NOT NULL)",
            "CREATE TABLE IF NOT EXISTS current_links(instance TEXT,cid TEXT,PRIMARY KEY(instance,cid))",
            # A private URL provisions a policy identity before any client has
            # contacted this process. Only the UI needs proof of a live request.
            "CREATE TABLE IF NOT EXISTS private_link_state(instance TEXT PRIMARY KEY,cid TEXT,confirmed INTEGER)",
            "CREATE VIEW IF NOT EXISTS connected_links AS "
            "SELECT l.rowid AS link_order,l.instance,l.cid FROM current_links l LEFT JOIN private_link_state p ON l.instance=p.instance "
            "WHERE p.instance IS NULL OR (p.cid=l.cid AND p.confirmed=1)",
            "CREATE TABLE IF NOT EXISTS chat_sessions("
            "cid TEXT NOT NULL, chat_path TEXT NOT NULL, token TEXT NOT NULL UNIQUE,"
            "mode TEXT NOT NULL DEFAULT 'inherit', project TEXT, revision INTEGER NOT NULL DEFAULT 1,"
            "PRIMARY KEY(cid,chat_path))",
            "CREATE TABLE IF NOT EXISTS policies(cid TEXT,project TEXT,revision INTEGER,data TEXT,"
            "PRIMARY KEY(cid,project))",
            "CREATE TABLE IF NOT EXISTS approvals("
            "id TEXT PRIMARY KEY, instance TEXT, cid TEXT, project TEXT, action TEXT,"
            "targets TEXT, impact TEXT, diff TEXT, args TEXT, snapshot TEXT, revision INTEGER,"
            "created REAL, expires REAL, status TEXT, result TEXT, session_token TEXT)",
            "CREATE INDEX IF NOT EXISTS approvals_state ON approvals(instance,status)",
            "CREATE TABLE IF NOT EXISTS owner_notes("
            "id TEXT PRIMARY KEY, cid TEXT NOT NULL, text TEXT NOT NULL, mode TEXT NOT NULL,"
            "status TEXT NOT NULL, created_at REAL NOT NULL, delivered_at REAL, delivered_tool TEXT,"
            "sender TEXT NOT NULL DEFAULT 'owner')",
            "CREATE INDEX IF NOT EXISTS owner_notes_queue ON owner_notes(status,created_at)",
            "CREATE TABLE IF NOT EXISTS activity("
            "seq INTEGER PRIMARY KEY AUTOINCREMENT, aid TEXT, cid TEXT, project TEXT,"
            "action TEXT, status TEXT, created REAL, summary TEXT, log TEXT)",
            "CREATE TABLE IF NOT EXISTS active_tool_calls("
            "instance TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL,"
            "action TEXT NOT NULL, started REAL NOT NULL, summary TEXT, chat_path TEXT,"
            "PRIMARY KEY(instance,id))",
            "CREATE TABLE IF NOT EXISTS local_job_controls("
            "instance TEXT, id TEXT, approval_id TEXT, cid TEXT, requested INTEGER DEFAULT 0,"
            "finished REAL, outcome TEXT, PRIMARY KEY(instance,id))",
            "CREATE TABLE IF NOT EXISTS last_tool_calls("
            "instance TEXT PRIMARY KEY, id TEXT NOT NULL, project TEXT NOT NULL,"
            "action TEXT NOT NULL, status TEXT NOT NULL, finished REAL NOT NULL, summary TEXT, chat_path TEXT)",
            "CREATE TABLE IF NOT EXISTS handles("
            "id TEXT, kind TEXT, cid TEXT, project TEXT, permission TEXT, target TEXT,"
            "session_token TEXT, PRIMARY KEY(id,kind))",
            "CREATE TABLE IF NOT EXISTS window_captures("
            "path TEXT PRIMARY KEY, cid TEXT NOT NULL, project TEXT NOT NULL, expires REAL NOT NULL)",
            "CREATE TABLE IF NOT EXISTS progress_updates("
            "id TEXT PRIMARY KEY, instance TEXT NOT NULL, cid TEXT NOT NULL, session_token TEXT, "
            "project TEXT, stage TEXT NOT NULL, summary TEXT NOT NULL, step TEXT, plan_json TEXT, "
            "need_attention INTEGER NOT NULL DEFAULT 0, created_at REAL NOT NULL)",
            "CREATE INDEX IF NOT EXISTS progress_updates_recent ON progress_updates(instance,created_at DESC)",
            "CREATE TABLE IF NOT EXISTS media_attachments("
            "id TEXT PRIMARY KEY, instance TEXT NOT NULL, cid TEXT NOT NULL, chat_path TEXT NOT NULL, "
            "session_token TEXT, project TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, "
            "filename TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, "
            "token TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', "
            "created_at REAL NOT NULL, expires_at REAL NOT NULL)",
            "CREATE INDEX IF NOT EXISTS media_attachments_chat "
            "ON media_attachments(instance,chat_path,status,created_at)",
        )
        with self.tx() as db:
            for stmt in ddl:
                db.execute(stmt)
            # A NULL name records a skipped prompt. Only grandfather existing ids once.
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='connection_names'").fetchone():
                db.execute("CREATE TABLE connection_names(cid TEXT PRIMARY KEY, name TEXT)")
                db.execute("INSERT INTO connection_names(cid) SELECT id FROM connections")
            # Authentication and ticket routing must keep using the original connections.label.
            db.execute(
                "CREATE VIEW IF NOT EXISTS connection_display AS "
                "SELECT c.id,coalesce(n.name,c.label) AS label FROM connections c "
                "LEFT JOIN connection_names n ON n.cid=c.id"
            )
            # Public serials follow the ticket through draft promotion and re-pairing.
            if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_names'").fetchone():
                db.execute("CREATE TABLE session_names(id INTEGER PRIMARY KEY, token TEXT UNIQUE, name TEXT)")
                db.execute("INSERT INTO session_names(token,name) SELECT token,'' FROM chat_sessions ORDER BY rowid")
            db.execute(
                "CREATE TRIGGER IF NOT EXISTS register_session_name AFTER INSERT ON chat_sessions "
                "BEGIN INSERT OR IGNORE INTO session_names(token) VALUES (new.token); END"
            )
            self.migrate_notes(db)
            cols = {row["name"] for row in db.execute("PRAGMA table_info(chat_sessions)").fetchall()}
            if "mode" not in cols:
                db.execute("ALTER TABLE chat_sessions ADD COLUMN mode TEXT NOT NULL DEFAULT 'inherit'")
            if "project" not in cols:
                db.execute("ALTER TABLE chat_sessions ADD COLUMN project TEXT")
            if "revision" not in cols:
                db.execute("ALTER TABLE chat_sessions ADD COLUMN revision INTEGER NOT NULL DEFAULT 1")
            for tbl in ("approvals", "handles"):
                scols = {row["name"] for row in db.execute(f"PRAGMA table_info({tbl})").fetchall()}
                if "session_token" not in scols:
                    db.execute(f"ALTER TABLE {tbl} ADD COLUMN session_token TEXT")
            db.execute(
                "CREATE VIEW IF NOT EXISTS approval_display AS "
                "SELECT a.id, CASE WHEN n.id IS NULL THEN c.label ELSE "
                "coalesce(nullif(n.name,''),'#'||n.id)||' · '||c.label END AS label "
                "FROM approvals a JOIN connection_display c ON c.id=a.cid "
                "LEFT JOIN session_names n ON n.token=a.session_token"
            )
            for tbl in ("active_tool_calls", "last_tool_calls"):
                tcols = {row["name"] for row in db.execute(f"PRAGMA table_info({tbl})").fetchall()}
                if "summary" not in tcols:
                    db.execute(f"ALTER TABLE {tbl} ADD COLUMN summary TEXT")
                if "chat_path" not in tcols:
                    db.execute(f"ALTER TABLE {tbl} ADD COLUMN chat_path TEXT")
                if "cid" not in tcols:
                    db.execute(f"ALTER TABLE {tbl} ADD COLUMN cid TEXT")
                if tbl == "last_tool_calls" and "started" not in tcols:
                    db.execute("ALTER TABLE last_tool_calls ADD COLUMN started REAL")

    def _connect(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA busy_timeout=5000")
        db.execute("PRAGMA synchronous=NORMAL")
        return db

    @contextmanager
    def tx(self):
        db = self._connect()
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    @contextmanager
    def read_tx(self):
        db = self._connect()
        try:
            db.execute("PRAGMA query_only=ON")
            yield db
        finally:
            db.close()

    def language(self):
        return resolve_lang(load_ui_lang_pref(self.directory))

    def _text(self, key, **kwargs):
        return t(key, directory=self.directory, **kwargs)

    @staticmethod
    def _generate_session_ticket() -> str:
        raw = secrets.token_hex(6).upper()
        return f"GB-{raw[0:4]}-{raw[4:8]}-{raw[8:12]}"

    @staticmethod
    def _migrate_session_owner(db, instance, old_cid, new_cid, token):
        if old_cid == new_cid:
            return
        db.execute(
            "UPDATE owner_notes SET cid=? WHERE instance=? AND session_token=?",
            (new_cid, instance, token),
        )
        db.execute(
            "UPDATE reply_bindings SET cid=? WHERE instance=? AND session_token=?",
            (new_cid, instance, token),
        )
        db.execute(
            "UPDATE progress_updates SET cid=? WHERE instance=? AND session_token=?",
            (new_cid, instance, token),
        )
        db.execute(
            "UPDATE media_attachments SET cid=? WHERE instance=? AND session_token=?",
            (new_cid, instance, token),
        )

    @staticmethod
    def is_gemini_sibling(db, cid_a, cid_b, *, instance=None):
        if not isinstance(cid_a, str) or not isinstance(cid_b, str):
            return False
        if cid_a == cid_b:
            return True
        if instance is not None:
            return bool(db.execute(
                "SELECT 1 FROM connections a "
                "JOIN current_links cla ON cla.cid = a.id AND cla.instance = ? "
                "JOIN current_links clb ON clb.cid = ? AND clb.instance = ? "
                "JOIN connections b ON b.id = clb.cid "
                "WHERE a.id = ? AND a.label LIKE 'Gemini%' AND b.label LIKE 'Gemini%' LIMIT 1",
                (instance, cid_b, instance, cid_a),
            ).fetchone())
        return bool(db.execute(
            "SELECT 1 FROM connections a "
            "JOIN current_links cla ON cla.cid = a.id "
            "JOIN current_links clb ON clb.cid = ? AND clb.instance = cla.instance "
            "JOIN connections b ON b.id = clb.cid "
            "WHERE a.id = ? AND a.label LIKE 'Gemini%' AND b.label LIKE 'Gemini%' LIMIT 1",
            (cid_b, cid_a),
        ).fetchone())

    @classmethod
    def approval_accessible(cls, db, row, cid, *, session=None):
        if row["cid"] == cid:
            return True
        if not session or not session.get("token"):
            return False
        row_token = row["session_token"]
        if row_token is None and row["snapshot"]:
            try:
                snap = json.loads(row["snapshot"])
            except ValueError:
                snap = None
            if isinstance(snap, dict) and isinstance(snap.get("session"), dict):
                row_token = snap["session"].get("token")
        if not row_token or row_token != session["token"]:
            return False
        return (
            cls.is_gemini_sibling(db, cid, row["cid"], instance=row["instance"])
            and cls.resolve_chat_session(db, cid, row_token) is not None
        )

    def chat_ticket(self, instance, cid, path, draft_token=None, *, lookup_only=False):
        """Local control plane only. The first registration opts this connection into ticket checks."""
        permanent = CHAT_PATH.fullmatch(path) if isinstance(path, str) else None
        if not permanent and not (isinstance(path, str) and re.fullmatch(r"draft:[0-9a-f-]{36}", path)):
            raise Problem("invalid_request", self._text("session.invalid_path"))
        if not isinstance(cid, str) or (draft_token is not None and not isinstance(draft_token, str)):
            raise Problem("invalid_request", self._text("session.invalid_connection_or_draft"))
        with self.tx() as db:
            if not db.execute("SELECT 1 FROM current_links WHERE instance=? AND cid=?", (instance, cid)).fetchone():
                raise Problem("not_found", self._text("session.connection_unavailable"))
            row = db.execute(
                "SELECT token, mode, project, revision FROM chat_sessions WHERE cid=? AND chat_path=?", (cid, path)
            ).fetchone()
            if row:
                if draft_token and row["token"] != draft_token:
                    raise Problem("conflict", self._text("session.draft_mismatch"))
                return {
                    "sessionToken": row["token"],
                    "mode": row["mode"],
                    "project": row["project"],
                    "revision": row["revision"],
                }
            if lookup_only:
                return {"sessionToken": None}
            is_gemini_target = bool(
                db.execute("SELECT 1 FROM connections WHERE id=? AND label LIKE 'Gemini%'", (cid,)).fetchone()
            )
            if draft_token:
                draft = self.get_chat_session(db, cid, draft_token)
                if draft and draft["path"].startswith("draft:"):
                    if permanent:
                        db.execute("UPDATE chat_sessions SET chat_path=? WHERE cid=? AND token=?", (path, cid, draft_token))
                        for tbl in ("active_tool_calls", "last_tool_calls"):
                            db.execute(f"UPDATE {tbl} SET chat_path=? WHERE instance=? AND chat_path=?",
                                       (path, instance, draft["path"]))
                    return {
                        "sessionToken": draft_token,
                        "mode": draft["mode"],
                        "project": draft["project"],
                        "revision": draft["revision"],
                    }
                if permanent and is_gemini_target:
                    prior = db.execute(
                        "SELECT cs.cid, cs.chat_path, cs.token, cs.mode, cs.project, cs.revision, src.label "
                        "FROM chat_sessions cs "
                        "LEFT JOIN connections src ON src.id = cs.cid "
                        "WHERE cs.token = ? LIMIT 1",
                        (draft_token,),
                    ).fetchone()
                    if prior is None:
                        # Token is unknown in local DB (e.g. after DB reset / reinstall);
                        # mint a fresh server-generated ticket instead of deadlocking the chat.
                        token = self._generate_session_ticket()
                        db.execute(
                            "INSERT INTO chat_sessions(cid,chat_path,token,mode,revision) VALUES (?,?,?,'inherit',1)",
                            (cid, path, token),
                        )
                        return {"sessionToken": token, "mode": "inherit", "project": None, "revision": 1}
                    src_is_gemini = isinstance(prior["label"], str) and prior["label"].startswith("Gemini")
                    if src_is_gemini and (prior["chat_path"] == path or prior["chat_path"].startswith("draft:")):
                        prior_active = bool(
                            db.execute(
                                "SELECT 1 FROM current_links WHERE instance=? AND cid=?",
                                (instance, prior["cid"]),
                            ).fetchone()
                        )
                        if prior_active:
                            # Keep active same-instance sibling ownership consistent; only promote draft paths.
                            if prior["chat_path"].startswith("draft:"):
                                existing_perm = db.execute(
                                    "SELECT token FROM chat_sessions WHERE cid=? AND chat_path=?",
                                    (prior["cid"], path),
                                ).fetchone()
                                if existing_perm and existing_perm["token"] != draft_token:
                                    raise Problem("conflict", self._text("session.draft_mismatch"))
                                db.execute(
                                    "UPDATE chat_sessions SET chat_path=? WHERE cid=? AND token=?",
                                    (path, prior["cid"], draft_token),
                                )
                                for tbl in ("active_tool_calls", "last_tool_calls"):
                                    db.execute(
                                        f"UPDATE {tbl} SET chat_path=? WHERE instance=? AND chat_path=?",
                                        (path, instance, prior["chat_path"]),
                                    )
                            return {
                                "sessionToken": draft_token,
                                "mode": prior["mode"],
                                "project": prior["project"],
                                "revision": prior["revision"],
                            }
                        # Explicit local owner recovery (e.g. after Quick Tunnel restart / re-pair):
                        # rebind this chat's existing Gemini ticket, session mode & bound project to the active connection.
                        db.execute(
                            "UPDATE chat_sessions SET cid=?, chat_path=? WHERE token=?",
                            (cid, path, draft_token),
                        )
                        self._migrate_session_owner(db, instance, prior["cid"], cid, draft_token)
                        if prior["chat_path"].startswith("draft:"):
                            for tbl in ("active_tool_calls", "last_tool_calls"):
                                db.execute(
                                    f"UPDATE {tbl} SET chat_path=? WHERE instance=? AND chat_path=?",
                                    (path, instance, prior["chat_path"]),
                                )
                        return {
                            "sessionToken": draft_token,
                            "mode": prior["mode"],
                            "project": prior["project"],
                            "revision": prior["revision"],
                        }
                key = "session.ticket_mismatch" if permanent else "session.draft_wrong_connection"
                raise Problem("conflict", self._text(key))
            # /agent alone is not proof that a different connection owns the same assistant.
            if permanent and permanent["chat_id"] and is_gemini_target:
                stale = db.execute(
                    "SELECT cs.cid, cs.token, cs.mode, cs.project, cs.revision "
                    "FROM chat_sessions cs "
                    "JOIN connections src ON src.id = cs.cid "
                    "WHERE cs.chat_path = ? AND src.label LIKE 'Gemini%' "
                    "AND cs.cid NOT IN (SELECT cid FROM current_links WHERE instance = ?) "
                    "ORDER BY cs.rowid DESC LIMIT 1",
                    (path, instance),
                ).fetchone()
                if stale:
                    db.execute("UPDATE chat_sessions SET cid=? WHERE token=?", (cid, stale["token"]))
                    self._migrate_session_owner(db, instance, stale["cid"], cid, stale["token"])
                    return {
                        "sessionToken": stale["token"],
                        "mode": stale["mode"],
                        "project": stale["project"],
                        "revision": stale["revision"],
                    }
            token = self._generate_session_ticket()
            db.execute(
                "INSERT INTO chat_sessions(cid,chat_path,token,mode,revision) VALUES (?,?,?,'inherit',1)",
                (cid, path, token),
            )
            return {"sessionToken": token, "mode": "inherit", "project": None, "revision": 1}

    @staticmethod
    def get_chat_session(db, cid, token):
        if not isinstance(token, str):
            return None
        row = db.execute(
            "SELECT cid, chat_path, token, mode, project, revision FROM chat_sessions WHERE cid=? AND token=?", (cid, token)
        ).fetchone()
        if not row:
            return None
        return {
            "cid": row["cid"],
            "path": row["chat_path"],
            "token": row["token"],
            "mode": row["mode"],
            "project": row["project"],
            "revision": row["revision"],
        }

    @classmethod
    def resolve_chat_session(cls, db, cid, token):
        if session := cls.get_chat_session(db, cid, token):
            return session
        if isinstance(token, str) and token:
            row = db.execute(
                "SELECT cs.cid, cs.chat_path, cs.token, cs.mode, cs.project, cs.revision "
                "FROM chat_sessions cs "
                "JOIN connections target ON target.id=? "
                "JOIN current_links cl_target ON cl_target.cid=target.id "
                "JOIN current_links cl_src ON cl_src.cid=cs.cid AND cl_src.instance=cl_target.instance "
                "JOIN connections src ON src.id=cs.cid "
                "WHERE cs.token=? AND target.label LIKE 'Gemini%' AND src.label LIKE 'Gemini%' "
                "LIMIT 1",
                (cid, token),
            ).fetchone()
            if row:
                return {
                    "cid": row["cid"],
                    "path": row["chat_path"],
                    "token": row["token"],
                    "mode": row["mode"],
                    "project": row["project"],
                    "revision": row["revision"],
                }
        return None

    def check_chat_ticket(self, cid, token):
        with self.read_tx() as db:
            if token is None and not db.execute("SELECT 1 FROM chat_sessions WHERE cid=? LIMIT 1", (cid,)).fetchone():
                return None
            if session := self.resolve_chat_session(db, cid, token):
                return session
        raise PermissionError(self._text("session.ticket_required"))

    def _stale_session_approvals(self, db, instance, token):
        for apr in db.execute(
            "SELECT * FROM approvals WHERE instance=? AND status IN ('pending','approved')", (instance,)
        ).fetchall():
            if apr["session_token"] == token:
                self.finish(db, apr, "stale", self._text("activity.session_changed"))
                continue
            try:
                snap = json.loads(apr["snapshot"]) if apr["snapshot"] else None
            except ValueError:
                snap = None
            if isinstance(snap, dict) and isinstance(snap.get("session"), dict) and snap["session"].get("token") == token:
                self.finish(db, apr, "stale", self._text("activity.session_changed"))

    def set_chat_mode(self, instance, cid, path, mode):
        if not isinstance(cid, str) or not isinstance(path, str) or mode not in SESSION_MODES:
            raise Problem("invalid_request", self._text("session.invalid_mode"))
        with self.tx() as db:
            if not db.execute("SELECT 1 FROM current_links WHERE instance=? AND cid=?", (instance, cid)).fetchone():
                raise Problem("not_found", self._text("session.connection_unavailable"))
            row = db.execute(
                "UPDATE chat_sessions SET mode=?, revision=revision+1 WHERE cid=? AND chat_path=? "
                "RETURNING token, mode, project, revision",
                (mode, cid, path),
            ).fetchone()
            if not row:
                raise Problem("not_found", self._text("session.no_ticket"))
            self._stale_session_approvals(db, instance, row["token"])
            return {
                "cid": cid,
                "path": path,
                "mode": row["mode"],
                "project": row["project"],
                "revision": row["revision"],
            }

    def set_chat_project(self, instance, cid, path, project, *, projects=None):
        if not isinstance(cid, str) or not isinstance(path, str) or (project is not None and not isinstance(project, str)):
            raise Problem("invalid_request", self._text("session.invalid_project"))
        bound = project.strip() if isinstance(project, str) else None
        if not bound:
            bound = None
        if bound is not None and projects is not None and bound not in projects:
            raise Problem("not_found", self._text("workspace.not_found", project_id=bound))
        with self.tx() as db:
            if not db.execute("SELECT 1 FROM current_links WHERE instance=? AND cid=?", (instance, cid)).fetchone():
                raise Problem("not_found", self._text("session.connection_unavailable"))
            row = db.execute(
                "UPDATE chat_sessions SET project=?, revision=revision+1 WHERE cid=? AND chat_path=? "
                "RETURNING token, mode, project, revision",
                (bound, cid, path),
            ).fetchone()
            if not row:
                raise Problem("not_found", self._text("session.no_ticket"))
            self._stale_session_approvals(db, instance, row["token"])
            return {
                "cid": cid,
                "path": path,
                "mode": row["mode"],
                "project": row["project"],
                "revision": row["revision"],
            }

    def list_chat_sessions(self, instance, chat_path: str | None = None):
        with self.read_tx() as db:
            select = (
                "SELECT cid, chat_path, mode, project, revision, n.id AS number, n.name FROM chat_sessions s "
                "JOIN session_names n ON n.token=s.token "
                "WHERE cid IN (SELECT cid FROM current_links WHERE instance=?) "
                "AND chat_path NOT LIKE 'draft:%'"
            )
            rows = list(db.execute(select + " ORDER BY s.rowid DESC LIMIT 50", (instance,)).fetchall())
            if isinstance(chat_path, str) and chat_path and not chat_path.startswith("draft:"):
                seen = {(r["cid"], r["chat_path"]) for r in rows}
                extra = db.execute(
                    select + " AND chat_path=? ORDER BY s.rowid DESC",
                    (instance, chat_path),
                ).fetchall()
                for r in extra:
                    key = (r["cid"], r["chat_path"])
                    if key not in seen:
                        rows.append(r)
                        seen.add(key)
            return [
                {
                    "cid": r["cid"],
                    "path": r["chat_path"],
                    "number": r["number"],
                    "name": r["name"] or "",
                    "mode": r["mode"],
                    "project": r["project"],
                    "revision": r["revision"],
                }
                for r in rows
            ]

    def register_catalog(self, instance, config, links, *, private_cid=None):
        with self.tx() as db:
            # Reset even for a fixed origin. Names and permissions persist by cid.
            db.execute("DELETE FROM private_link_state")
            if private_cid:
                db.execute("INSERT INTO private_link_state VALUES (?,?,0)", (instance, private_cid))
            # A previous server could have exited during an invocation.
            db.execute("DELETE FROM active_tool_calls WHERE instance=?", (instance,))
            db.execute("DELETE FROM local_job_controls WHERE instance=?", (instance,))
            db.execute("DELETE FROM current_links WHERE instance<>?", (instance,))
            for row in db.execute(
                "SELECT * FROM approvals WHERE instance<>? AND status IN ('pending','approved')",
                (instance,),
            ).fetchall():
                self.finish(db, row, "stale", self._text("activity.connection_changed"))
            previous = db.execute("SELECT data FROM catalogs WHERE instance=?", (instance,)).fetchone()
            if previous:
                old = json.loads(previous["data"])
                if old.get("plugins", []) != config.get("plugins", []):
                    self.reset_plugin_grants(db, links)
                for project, spec in old["projects"].items():
                    if spec != config["projects"].get(project):
                        for cid in links:
                            policy = {key: "deny" for key in KEYS}
                            policy.update(
                                connectionId=cid,
                                tasks={},
                                plugins={},
                                command="deny",
                                commandAllowPrefixes=[],
                            )
                            db.execute(
                                "UPDATE policies SET revision=revision+1,data=? WHERE cid=? AND project=?",
                                (json.dumps(policy), cid, project),
                            )
                        rows = db.execute(
                            "SELECT * FROM approvals WHERE instance=? AND project=? AND status IN ('pending','approved')",
                            (instance, project),
                        ).fetchall()
                        for row in rows:
                            self.finish(db, row, "stale", self._text("activity.project_changed"))
            db.execute("INSERT OR REPLACE INTO catalogs VALUES (?,?)", (instance, json.dumps(config)))

    def reset_plugin_grants(self, db, links):
        for cid in links:
            for row in db.execute("SELECT * FROM policies WHERE cid=?", (cid,)).fetchall():
                policy = json.loads(row["data"])
                if policy.get("plugins"):
                    policy["plugins"] = {}
                    db.execute(
                        "UPDATE policies SET revision=revision+1,data=? WHERE cid=? AND project=?",
                        (json.dumps(policy), cid, row["project"]),
                    )
                    self.stale_approvals(db, cid, row["project"])

    def catalog(self, instance):
        with self.read_tx() as db:
            row = db.execute("SELECT data FROM catalogs WHERE instance=?", (instance,)).fetchone()
        if not row:
            raise Problem("unavailable", self._text("approval.catalog_unavailable"))
        return json.loads(row[0])

    def confirm_private_link(self, instance, cid):
        with self.tx() as db:
            db.execute("UPDATE private_link_state SET confirmed=1 WHERE instance=? AND cid=? AND confirmed=0",
                       (instance, cid))

    def sync_links(self, instance, links):
        with self.tx() as db:
            prev_cids = [
                r[0] for r in db.execute("SELECT cid FROM current_links WHERE instance=?", (instance,)).fetchall()
            ]
            db.execute("DELETE FROM current_links WHERE instance=?", (instance,))
            db.executemany("INSERT OR REPLACE INTO connections VALUES (?,?)", links.items())
            db.executemany("INSERT INTO current_links VALUES (?,?)", ((instance, cid) for cid in links))
            # When re-pairing replaces a single previous connection, carry over its project policies seamlessly.
            if len(links) == 1:
                new_cid = next(iter(links))
                has_policy = db.execute("SELECT 1 FROM policies WHERE cid=? LIMIT 1", (new_cid,)).fetchone()
                if not has_policy:
                    old_candidates = [c for c in prev_cids if c != new_cid]
                    if not old_candidates:
                        old_candidates = [
                            r[0]
                            for r in db.execute(
                                "SELECT DISTINCT cid FROM policies WHERE cid<>? ORDER BY rowid DESC LIMIT 1",
                                (new_cid,),
                            ).fetchall()
                        ]
                    for old_cid in old_candidates:
                        rows = db.execute(
                            "SELECT project, revision, data FROM policies WHERE cid=?", (old_cid,)
                        ).fetchall()
                        if rows:
                            for project, revision, data in rows:
                                parsed = json.loads(data)
                                parsed["connectionId"] = new_cid
                                db.execute(
                                    "INSERT OR IGNORE INTO policies(cid, project, revision, data) VALUES (?,?,?,?)",
                                    (new_cid, project, revision, json.dumps(parsed, ensure_ascii=False)),
                                )
                            break

    def _validated_name(self, name):
        if not isinstance(name, str) or any(unicodedata.category(ch) in {"Cc", "Cf", "Cs", "Zl", "Zp"} for ch in name):
            raise Problem("invalid_name", self._text("connection.invalid_name"))
        label = unicodedata.normalize("NFC", name.strip())
        if (name and not label) or len(label) > 32:
            raise Problem("invalid_name", self._text("connection.invalid_name"))
        return label

    def set_session_name(self, instance, number, name):
        if type(number) is not int or not 0 < number < 2**63:
            raise Problem("invalid_request", self._text("session.invalid_path"))
        label = self._validated_name(name)
        with self.tx() as db:
            if not db.execute("SELECT 1" + SESSION_LINKS + "AND n.id=?", (instance, number)).fetchone():
                raise Problem("not_found", self._text("session.connection_unavailable"))
            if label:
                others = db.execute("SELECT n.name" + SESSION_LINKS + "AND n.id<>? AND n.name IS NOT NULL", (instance, number))
                if any(_name_key(r[0]) == _name_key(label) for r in others):
                    raise Problem("duplicate_name", self._text("session.duplicate_name"))
            db.execute("UPDATE session_names SET name=? WHERE id=?", (label, number))
            return {"number": number, "name": label}

    def set_connection_name(self, instance, cid, name):
        if not isinstance(cid, str) or not cid or not cid.isprintable():
            raise Problem("invalid_connection", self._text("connection.invalid_connection"))
        label = self._validated_name(name)
        with self.tx() as db:
            row = db.execute(
                "SELECT c.label FROM connections c JOIN current_links l ON l.cid=c.id "
                "WHERE l.instance=? AND c.id=?", (instance, cid),
            ).fetchone()
            if not row:
                raise Problem("invalid_connection", self._text("connection.invalid_connection"))
            if label:
                key = _name_key(label)
                others = db.execute(
                    "SELECT c.label,n.name FROM current_links l JOIN connections c ON c.id=l.cid "
                    "LEFT JOIN connection_names n ON n.cid=c.id WHERE l.instance=? AND c.id<>?",
                    (instance, cid),
                )
                if any(_name_key(value) == key for other in others for value in other if value):
                    raise Problem("duplicate_name", self._text("connection.duplicate_name"))
            db.execute("INSERT OR REPLACE INTO connection_names(cid,name) VALUES (?,?)", (cid, label or None))
            return {"id": cid, "label": label or row["label"]}

    @staticmethod
    def policy(db, cid, project):
        row = db.execute(
            "SELECT revision,data FROM policies WHERE cid=? AND project=?", (cid, project)
        ).fetchone()
        return (row[0], json.loads(row[1])) if row else (0, {})

    def save(self, project, policy, revision, projects, plugins, *, commands=False):
        if not isinstance(project, str) or project not in projects or not isinstance(policy, dict):
            raise Problem("invalid_policy", self._text("approval.invalid_policy"))
        tasks = policy.get("tasks")
        plugin_modes = policy.get("plugins")
        required = KEYS | {"tasks", "plugins", "connectionId"}
        allowed = required | ({"command", "commandAllowPrefixes"} if commands else set())
        if (
            not required <= set(policy) <= allowed
            or type(revision) is not int
            or not isinstance(policy["connectionId"], str)
            or any(policy[k] not in MODES for k in KEYS)
            or ("command" in policy and policy["command"] not in MODES)
            or ("commandAllowPrefixes" in policy and not valid_prefixes(policy["commandAllowPrefixes"]))
            or not isinstance(tasks, dict)
            or set(tasks) - set(projects[project]["tasks"])
            or any(v not in MODES for v in tasks.values())
            or not isinstance(plugin_modes, dict)
            or set(plugin_modes) - plugins
            or any(v not in MODES for v in plugin_modes.values())
        ):
            raise Problem("invalid_policy", self._text("approval.invalid_policy_options"))
        cid = policy["connectionId"]
        with self.tx() as db:
            if not db.execute("SELECT 1 FROM current_links WHERE cid=?", (cid,)).fetchone():
                raise Problem("unknown_connection", self._text("approval.unknown_connection"))
            saved_revision, previous = self.policy(db, cid, project)
            if saved_revision != revision:
                raise Problem("revision_conflict", self._text("approval.policy_revision_conflict"))
            policy = dict(policy)
            if commands:
                policy.setdefault("command", previous.get("command", "ask"))
                policy.setdefault("commandAllowPrefixes", previous.get("commandAllowPrefixes", []))
            db.execute(
                "INSERT OR REPLACE INTO policies VALUES (?,?,?,?)",
                (cid, project, revision + 1, json.dumps(policy)),
            )
            self.event(
                db,
                None,
                cid,
                project,
                "policy.save",
                "succeeded",
                self._text("activity.policy_saved", revision=revision + 1),
            )
            self.stale_approvals(db, cid, project)
        return {"projectId": project, "policy": policy, "revision": revision + 1}

    def stale_approvals(self, db, cid, project, keep=None):
        for row in db.execute(
            """SELECT * FROM approvals
            WHERE cid=? AND project=? AND status IN ('pending','approved') AND id IS NOT ?""",
            (cid, project, keep),
        ).fetchall():
            self.finish(db, row, "stale", self._text("approval.policy_changed"))

    @staticmethod
    def event(db, aid, cid, project, action, status, summary, log=None):
        db.execute(
            "INSERT INTO activity(aid,cid,project,action,status,created,summary,log) VALUES (?,?,?,?,?,?,?,?)",
            (aid, cid, project, action, status, time.time(), summary, log),
        )

    def finish(self, db, row, status, summary, result=None, log=None):
        db.execute(
            """UPDATE approvals SET status=?,result=?,
               impact=coalesce(json_extract(snapshot,'$.displayImpact'),impact),
               args=NULL,snapshot=NULL WHERE id=?""",
            (status, result, row["id"]),
        )
        self.event(db, row["id"], row["cid"], row["project"], row["action"], status, summary, log)

    def expire(self, db):
        for row in db.execute(
            "SELECT * FROM approvals WHERE expires<=? AND status IN ('pending','approved')",
            (time.time(),),
        ).fetchall():
            self.finish(db, row, "expired", self._text("activity.expired"))

    def expire_if_needed(self):
        with self.read_tx() as db:
            has_expired = db.execute(
                "SELECT 1 FROM approvals WHERE expires<=? AND status IN ('pending','approved') LIMIT 1",
                (time.time(),),
            ).fetchone() is not None
        if has_expired:
            with self.tx() as db:
                self.expire(db)

    def enqueue(
        self, db, instance, cid, project, action, targets, impact, diff, args, signature, revision,
        *, project_asks=True, display_impact=None, lang=None,
    ):
        self.expire(db)
        if (
            db.execute(
                "SELECT count(*) FROM approvals WHERE status IN ('pending','approved','running')"
            ).fetchone()[0]
            >= 64
        ):
            raise Problem("queue_full", self._text("approval.queue_full"))
        if isinstance(signature, dict) and signature.get("permissions"):
            lang = lang or self.language()
            options = []
            if project_asks:
                if action == "run_command":
                    _, policy = self.policy(db, cid, project)
                    options = command_allow_options(
                        command_prefix(args["command"]), policy.get("commandAllowPrefixes", []), lang=lang,
                    )
                else:
                    options = [{
                        "decision": "allow_all",
                        "label": t("approval.allow_all.label", lang=lang),
                        "hint": t("approval.allow_all.hint", lang=lang),
                    }]
            signature = dict(signature, allowOptions=options)
            if display_impact is not None and display_impact != impact:
                # Keep impact itself stable for execution revalidation, including older approvals.
                signature["displayImpact"] = display_impact
        aid, now = uuid.uuid4().hex, time.time()
        sess_token = (
            signature["session"].get("token")
            if isinstance(signature, dict) and isinstance(signature.get("session"), dict)
            else None
        )
        db.execute(
            "INSERT INTO approvals"
            "(id,instance,cid,project,action,targets,impact,diff,args,snapshot,revision,created,expires,status,result,session_token) "
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?)",
            (
                aid,
                instance,
                cid,
                project,
                action,
                json.dumps(targets),
                impact,
                diff,
                json.dumps(args),
                json.dumps(signature),
                revision,
                now,
                now + TTL,
                "pending",
                sess_token,
            ),
        )
        self.event(db, aid, cid, project, action, "pending", display_impact if display_impact is not None else impact)
        return aid

    @staticmethod
    def item(row):
        item = {
            "id": row["id"],
            "connectionId": row["cid"],
            "source": row["label"],
            "action": row["action"],
            "projectId": row["project"],
            "targets": json.loads(row["targets"]),
            "diff": row["diff"],
            "impact": row["display_impact"] if row["display_impact"] is not None else row["impact"],
            "createdAt": stamp(row["created"]),
            "expiresAt": stamp(row["expires"]),
            "status": "running" if row["status"] == "approved" else row["status"],
        }
        if row["status"] == "pending":
            item["allowOptions"] = json.loads(row["allow_options"] or "[]")
        if row["action"] == "run_command" and row["args"]:
            command = json.loads(row["args"])["command"]
            item.update(command=command, cwd=item["targets"][0], risk="normal" if command_prefix(command) else "high")
            if row["reply_notice"]:
                item["impact"] += " · " + row["reply_notice"]
        return item

    def decide(self, aid, decision, cid=None, *, instance=None, session=None):
        state = {
            "allow_once": "approved",
            "allow_similar": "approved",
            "allow_all": "approved",
            "deny": "denied",
            "cancel": "cancelled",
        }.get(decision)
        if not state or (cid is not None and decision != "cancel"):
            raise Problem("invalid_decision", self._text("approval.invalid_decision"))
        with self.tx() as db:
            self.expire(db)
            query = """SELECT a.*,json_extract(a.snapshot,'$.replyNotice') AS reply_notice,
                              json_extract(a.snapshot,'$.displayImpact') AS display_impact,c.label
                       FROM approvals a JOIN approval_display c ON c.id=a.id WHERE a.id=?"""
            row = db.execute(query, (aid,)).fetchone()
            if not row or (cid is not None and not self.approval_accessible(db, row, cid, session=session)) or (
                instance is not None and row["instance"] != instance
            ):
                raise Problem("not_found", self._text("approval.unknown_request"))
            if row["status"] != "pending" and not (
                state == "cancelled" and row["status"] == "approved"
            ):
                raise Problem("already_decided", self._text("approval.already_decided"))
            if decision in ("allow_all", "allow_similar"):
                self.allow_all(db, row, instance, decision)
            elif state == "approved":
                db.execute("UPDATE approvals SET status=? WHERE id=?", (state, aid))
                self.event(
                    db, aid, row["cid"], row["project"], row["action"], "approved",
                    self._text("activity.allow_once"),
                )
            else:
                key = "activity.denied" if state == "denied" else "activity.cancelled"
                self.finish(db, row, state, self._text(key))
            return self.item(db.execute(query, (aid,)).fetchone())

    def allow_all(self, db, row, instance, decision="allow_all"):
        aid, cid, project = row["id"], row["cid"], row["project"]
        if row["instance"] != instance or not db.execute(
            "SELECT 1 FROM current_links WHERE instance=? AND cid=?", (instance, cid)
        ).fetchone():
            raise Problem("unknown_connection", self._text("approval.connection_unavailable"))

        revision, policy = self.policy(db, cid, project)
        if revision != row["revision"]:
            raise Problem("revision_conflict", self._text("approval.policy_changed"))

        snapshot = json.loads(row["snapshot"])
        if not isinstance(snapshot, dict) or not snapshot.get("permissions"):
            raise Problem(
                "approval_refresh_required",
                self._text("approval.legacy"),
            )
        if snapshot.get("allowOptions") == []:
            raise Problem("invalid_decision", self._text("approval.only_once"))

        changed = []
        if row["action"] == "run_command":
            command = json.loads(row["args"])["command"]
            policy = {
                **dict.fromkeys(KEYS, "deny"), "connectionId": cid, "tasks": {},
                "plugins": {}, "command": "ask", "commandAllowPrefixes": [], **policy,
            }
            if policy["command"] != "ask":
                raise Problem("revision_conflict", self._text("approval.command_permission_changed"))
            if decision == "allow_similar":
                prefix = command_prefix(command)
                prefixes = policy["commandAllowPrefixes"]
                if prefix is None or prefix in prefixes or len(prefixes) >= 64:
                    raise Problem("invalid_decision", self._text("approval.command_prefix_ineligible"))
                policy["commandAllowPrefixes"] = [*prefixes, prefix]
                changed.append(self._text("activity.similar_command", prefix=prefix))
            else:
                policy["command"] = "allow"
                changed.append(self._text("activity.all_commands"))
        elif decision == "allow_similar":
            raise Problem("invalid_decision", self._text("approval.simple_commands_only"))
        else:
            for permission in dict.fromkeys(snapshot["permissions"]):
                if permission.startswith("task:"):
                    modes, key = policy["tasks"], permission[5:]
                elif permission.startswith("plugin:"):
                    modes, key = policy["plugins"], permission[7:]
                elif permission in KEYS:
                    modes, key = policy, permission
                else:
                    raise Problem("invalid_policy", self._text("approval.unknown_permission"))
                mode = modes.get(key)
                if mode == "allow":
                    continue
                if mode != "ask":
                    raise Problem("revision_conflict", self._text("approval.required_permissions_changed"))
                modes[key] = "allow"
                changed.append(permission)
            if not changed:
                raise Problem("revision_conflict", self._text("approval.permissions_already_updated"))

        revision += 1
        snapshot["decision"] = decision
        db.execute(
            "INSERT OR REPLACE INTO policies VALUES (?,?,?,?)",
            (cid, project, revision, json.dumps(policy)),
        )
        db.execute(
            "UPDATE approvals SET status='approved',revision=?,snapshot=? WHERE id=?",
            (revision, json.dumps(snapshot), aid),
        )
        self.event(
            db, aid, cid, project, "policy.save", "succeeded",
            self._text("activity.permissions_allowed", permissions=", ".join(changed), revision=revision),
        )
        self.event(
            db, aid, cid, project, row["action"], "approved",
            self._text("activity.allow_all") if decision == "allow_all" else self._text("activity.allow_similar"),
        )
        self.stale_approvals(db, cid, project, keep=aid)

    @staticmethod
    def start_tool_call(db, instance, project, action, summary=None, *, chat_path=None, cid=None):
        call_id = uuid.uuid4().hex
        db.execute(
            "INSERT INTO active_tool_calls(instance,id,project,action,started,summary,chat_path,cid) VALUES (?,?,?,?,?,?,?,?)",
            (instance, call_id, project, action, time.time(), summary, chat_path, cid),
        )
        return call_id

    def bind_local_job(self, instance, call_id, approval_id, cid):
        with self.tx() as db:
            db.execute("INSERT INTO local_job_controls(instance,id,approval_id,cid) VALUES (?,?,?,?)",
                       (instance, call_id, approval_id, cid))

    def requested_stops(self, instance):
        with self.read_tx() as db:
            return {row[0] for row in db.execute(
                "SELECT id FROM local_job_controls WHERE instance=? AND requested=1 AND outcome IS NULL",
                (instance,),
            )}

    def stop_call(self, instance, call_id):
        if not isinstance(call_id, str) or len(call_id) != 32:
            raise Problem("invalid_request", self._text("activity.invalid_call_id"))
        with self.tx() as db:
            # Keep completed acknowledgements briefly for concurrent native callers.
            db.execute("DELETE FROM local_job_controls WHERE finished<?",
                       (time.time() - 60,))
            changed = db.execute(
                "UPDATE local_job_controls SET requested=1 WHERE instance=? AND id=? AND outcome IS NULL",
                (instance, call_id),
            ).rowcount
            if not changed:
                raise Problem("not_found", self._text("activity.call_not_stoppable"))
        deadline = time.monotonic() + 8
        with closing(self._connect()) as db:
            while time.monotonic() < deadline:
                row = db.execute("SELECT outcome FROM local_job_controls WHERE instance=? AND id=?",
                                 (instance, call_id)).fetchone()
                if row is None or row[0] is not None:
                    if row and row[0] == "interrupted":
                        return {"id": call_id, "stopped": True, "status": "interrupted"}
                    raise Problem("already_finished", self._text("activity.job_already_finished"))
                time.sleep(.04)
        raise Problem("stop_pending", self._text("activity.stop_pending"))

    def finish_tool_call(self, instance, call_id, status, *, background=False):
        with self.tx() as db:
            row = db.execute(
                "SELECT project,action,summary,chat_path,cid,started FROM active_tool_calls WHERE instance=? AND id=?",
                (instance, call_id),
            ).fetchone()
            if row is not None:
                if background:
                    job = db.execute("SELECT approval_id,cid FROM local_job_controls WHERE instance=? AND id=?",
                                     (instance, call_id)).fetchone()
                    if job:
                        if job["approval_id"] and status == "interrupted":
                            # The earlier success receipt only returned a background job ID.
                            db.execute("UPDATE approvals SET status=?,result=NULL WHERE id=? AND status='succeeded'",
                                       (status, job["approval_id"]))
                        label = self._text(f"activity.status.{status}")
                        self.event(db, job["approval_id"], job["cid"], row["project"], row["action"],
                                   status, f"{row['action']} · {label}")
                db.execute("DELETE FROM active_tool_calls WHERE instance=? AND id=?", (instance, call_id))
                db.execute("DELETE FROM local_job_controls WHERE instance=? AND id=? AND requested=0",
                           (instance, call_id))
                db.execute("UPDATE local_job_controls SET outcome=?,finished=? WHERE instance=? AND id=?",
                           (status, time.time(), instance, call_id))
                db.execute(
                    "INSERT OR REPLACE INTO last_tool_calls"
                    "(instance,id,project,action,status,finished,summary,chat_path,cid,started) VALUES (?,?,?,?,?,?,?,?,?,?)",
                    (instance, call_id, row["project"], row["action"], status, time.time(), row["summary"],
                     row["chat_path"], row["cid"], row["started"]),
                )

    def dashboard(self, instance):
        self.expire_if_needed()
        with self.read_tx() as db:
            last = db.execute("SELECT * FROM last_tool_calls WHERE instance=?", (instance,)).fetchone()
            return {
                # Resolve paths at read time so approvals follow a draft into its permanent chat.
                # The global, paginated approval list is not a reliable per-chat busy signal.
                "activeApprovalScopes": [
                    {"connectionId": row["cid"], "sessionPath": row["chat_path"]}
                    for row in db.execute(
                        "SELECT DISTINCT a.cid, s.chat_path FROM approvals a "
                        "LEFT JOIN chat_sessions s ON s.token=a.session_token "
                        "WHERE a.instance=? AND a.status IN ('pending','approved','running')",
                        (instance,),
                    )
                ],
                "activeCalls": [
                    {
                        "id": row["id"], "action": row["action"], "projectId": row["project"],
                        "startedAt": stamp(row["started"]),
                        **({"summary": row["summary"]} if row["summary"] else {}),
                        **({"sessionPath": row["chat_path"]} if row["chat_path"] else {}),
                        **({"stoppable": True} if row["stoppable"] else {}),
                        **({"approvalId": row["approval_id"]} if row["approval_id"] else {}),
                    }
                    for row in db.execute(
                        "SELECT a.*, j.id IS NOT NULL AS stoppable, j.approval_id FROM active_tool_calls a "
                        "LEFT JOIN local_job_controls j USING(instance,id) WHERE a.instance=? ORDER BY a.started DESC,a.id",
                        (instance,),
                    )
                ],
                "lastToolCall": {
                    "id": last["id"], "action": last["action"], "projectId": last["project"],
                    "status": last["status"], "createdAt": stamp(last["finished"]),
                    **({"summary": last["summary"]} if last["summary"] else {}),
                    **({"sessionPath": last["chat_path"]} if last["chat_path"] else {}),
                } if last is not None else None,
                "connections": [
                    dict(r)
                    for r in db.execute(
                        "SELECT * FROM connection_display WHERE id IN (SELECT cid FROM connected_links WHERE instance=?) "
                        "ORDER BY label,id", (instance,)
                    )
                ],
                "policies": [
                    {
                        "projectId": r["project"],
                        "policy": json.loads(r["data"]),
                        "revision": r["revision"],
                    }
                    for r in db.execute(
                        "SELECT * FROM policies WHERE cid IN (SELECT cid FROM current_links)"
                    )
                ],
                "pendingCount": db.execute(
                    "SELECT count(*) FROM approvals WHERE status='pending'"
                ).fetchone()[0],
            }

    def approvals(self, cursor=None):
        bound = self.cursor_bound(cursor, directory=self.directory)
        items, size, last = [], 0, None
        self.expire_if_needed()
        with self.read_tx() as db:
            rows = db.execute(
                """WITH recent AS (
                SELECT rowid AS seq,id,cid,project,action,targets,diff,impact,created,expires,status,
                       json_extract(snapshot,'$.replyNotice') AS reply_notice,
                       json_extract(snapshot,'$.displayImpact') AS display_impact,
                       json_extract(snapshot,'$.allowOptions') AS allow_options,
                       CASE WHEN action='run_command' THEN args END AS args FROM approvals
                ORDER BY (status IN ('pending','approved','running')) DESC,created DESC LIMIT 80)
                SELECT r.*,c.label FROM recent r JOIN approval_display c ON c.id=r.id
                WHERE r.seq<? ORDER BY r.seq DESC""",
                (bound,),
            )
            for row in rows:
                item = self.item(row)
                size += len(json.dumps(item))
                if size > 800_000 and items:
                    return {"items": items, "nextCursor": last}
                items.append(item)
                last = str(row["seq"])
        return {"items": items, "nextCursor": None}

    @staticmethod
    def cursor_bound(cursor, *, directory=None):
        if cursor is not None and (
            not isinstance(cursor, str)
            or not cursor.isascii()
            or not cursor.isdigit()
            or len(cursor) > 18
        ):
            raise Problem("invalid_cursor", t("activity.invalid_cursor", directory=directory))
        return int(cursor) if cursor else 2**63 - 1

    def _progress_item(self, db, row):
        path = None
        if row["session_token"]:
            chat = self.get_chat_session(db, row["cid"], row["session_token"])
            if chat:
                path = chat["path"]
        plan = []
        if row["plan_json"]:
            try:
                parsed = json.loads(row["plan_json"])
                if isinstance(parsed, list):
                    plan = parsed
            except (TypeError, ValueError):
                plan = []
        return {
            "id": row["id"],
            "cid": row["cid"],
            "sessionPath": path,
            "projectId": row["project"],
            "stage": row["stage"],
            "summary": row["summary"],
            "step": row["step"],
            "plan": plan,
            "needAttention": bool(row["need_attention"]),
            "createdAt": stamp(row["created_at"]),
        }

    def record_progress(
        self,
        cid,
        summary,
        *,
        stage="explore",
        step=None,
        plan=None,
        need_attention=False,
        session_token=None,
        project=None,
    ):
        clean_summary = " ".join(str(summary or "").split()).strip()[:600]
        if not clean_summary:
            raise Problem("invalid_request", "summary is required")
        valid_stages = ("explore", "plan", "edit", "verify", "blocked")
        norm_stage = str(stage or "explore").strip().lower()
        if norm_stage not in valid_stages:
            norm_stage = "explore"
        clean_step = " ".join(str(step).split()).strip()[:32] if step is not None else None
        if clean_step == "":
            clean_step = None
        valid_statuses = ("pending", "in_progress", "done", "blocked")
        norm_plan = []
        if isinstance(plan, list):
            for entry in plan[:12]:
                if isinstance(entry, str):
                    text = " ".join(entry.split()).strip()[:120]
                    if text:
                        norm_plan.append({"item": text, "status": "pending"})
                elif isinstance(entry, dict):
                    text = " ".join(str(entry.get("item") or entry.get("text") or "").split()).strip()[:120]
                    if not text:
                        continue
                    st = str(entry.get("status") or "pending").strip().lower()
                    if st not in valid_statuses:
                        st = "pending"
                    norm_plan.append({"item": text, "status": st})
        plan_json = json.dumps(norm_plan, ensure_ascii=False) if norm_plan else None
        entry_id = uuid.uuid4().hex[:16]
        now = time.time()
        with self.tx() as db:
            row = db.execute(
                """INSERT INTO progress_updates(
                    id,instance,cid,session_token,project,stage,summary,step,plan_json,need_attention,created_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING *""",
                (
                    entry_id,
                    self.note_instance or "",
                    cid,
                    session_token,
                    project,
                    norm_stage,
                    clean_summary,
                    clean_step,
                    plan_json,
                    1 if need_attention else 0,
                    now,
                ),
            ).fetchone()
            db.execute(
                """DELETE FROM progress_updates WHERE instance=? AND id NOT IN (
                    SELECT id FROM progress_updates WHERE instance=? ORDER BY created_at DESC LIMIT 200
                )""",
                (self.note_instance or "", self.note_instance or ""),
            )
            return self._progress_item(db, row)

    def list_progress(self, limit=20):
        if self.note_instance is None:
            return []
        with self.read_tx() as db:
            rows = db.execute(
                "SELECT * FROM progress_updates WHERE instance=? ORDER BY created_at DESC LIMIT ?",
                (self.note_instance, max(1, min(int(limit), 50))),
            ).fetchall()
            return [self._progress_item(db, r) for r in rows]

    @staticmethod
    def _media_public_item(row):
        return {
            "id": row["id"],
            "kind": row["kind"],
            "filename": row["filename"],
            "mimeType": row["mime_type"],
            "sizeBytes": int(row["size_bytes"]),
            "projectId": row["project"],
            "chatPath": row["chat_path"],
            "status": row["status"],
            "createdAt": stamp(row["created_at"]),
            "expiresAt": stamp(row["expires_at"]),
        }

    def stage_media(
        self,
        instance,
        cid,
        chat_path,
        *,
        project,
        kind,
        path,
        filename,
        mime_type,
        size_bytes,
        session_token=None,
        ttl_seconds=900,
    ):
        if kind not in ("image", "video"):
            raise Problem("invalid_request", "Unsupported media kind.")
        if not isinstance(chat_path, str) or not chat_path.startswith("/"):
            raise Problem("invalid_request", self._text("session.invalid_path"))
        now = time.time()
        expires = now + max(60, min(int(ttl_seconds), 3600))
        media_id = "med_" + secrets.token_hex(12)
        token = secrets.token_urlsafe(32)
        with self.tx() as db:
            db.execute(
                "DELETE FROM media_attachments WHERE expires_at<=? OR (status<>'pending' AND created_at<=?)",
                (now, now - 3600),
            )
            row = db.execute(
                """INSERT INTO media_attachments(
                    id,instance,cid,chat_path,session_token,project,kind,path,filename,
                    mime_type,size_bytes,token,status,created_at,expires_at
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?) RETURNING *""",
                (
                    media_id,
                    instance,
                    cid,
                    chat_path,
                    session_token,
                    project,
                    kind,
                    str(path),
                    str(filename)[:240],
                    str(mime_type)[:120],
                    int(size_bytes),
                    token,
                    now,
                    expires,
                ),
            ).fetchone()
            db.execute(
                """DELETE FROM media_attachments WHERE instance=? AND status='pending' AND id NOT IN (
                    SELECT id FROM media_attachments WHERE instance=? AND status='pending'
                    ORDER BY created_at DESC LIMIT 32
                )""",
                (instance, instance),
            )
            return self._media_public_item(row)

    def list_media_attachments(self, instance, *, chat_path=None, limit=12):
        if not instance:
            return []
        now = time.time()
        cap = max(1, min(int(limit), 32))
        with self.read_tx() as db:
            if isinstance(chat_path, str) and chat_path.startswith("/"):
                rows = db.execute(
                    """SELECT * FROM media_attachments
                    WHERE instance=? AND chat_path=? AND status='pending' AND expires_at>?
                    ORDER BY created_at ASC LIMIT ?""",
                    (instance, chat_path, now, cap),
                ).fetchall()
            else:
                rows = db.execute(
                    """SELECT * FROM media_attachments
                    WHERE instance=? AND status='pending' AND expires_at>?
                    ORDER BY created_at ASC LIMIT ?""",
                    (instance, now, cap),
                ).fetchall()
            return [self._media_public_item(r) for r in rows]

    def prepare_media(self, instance, media_id, *, chat_path=None):
        if not isinstance(media_id, str) or not re.fullmatch(r"med_[0-9a-f]{24}", media_id):
            raise Problem("invalid_request", "Invalid media attachment ID.")
        now = time.time()
        with self.read_tx() as db:
            row = db.execute(
                "SELECT * FROM media_attachments WHERE id=? AND instance=? AND status='pending' AND expires_at>?",
                (media_id, instance, now),
            ).fetchone()
        if not row:
            raise Problem("not_found", "Media attachment not found or expired.")
        if chat_path is not None and row["chat_path"] != chat_path:
            raise Problem("not_found", "Media attachment does not belong to this chat.")
        return {
            **self._media_public_item(row),
            "token": row["token"],
        }

    def resolve_media_download(self, instance, media_id, token):
        if (not isinstance(media_id, str) or not re.fullmatch(r"med_[0-9a-f]{24}", media_id)
                or not isinstance(token, str) or not token):
            return None
        now = time.time()
        with self.read_tx() as db:
            row = db.execute(
                "SELECT * FROM media_attachments WHERE id=? AND instance=? AND status='pending' AND expires_at>?",
                (media_id, instance, now),
            ).fetchone()
        if not row or not secrets.compare_digest(row["token"], token):
            return None
        return {
            "id": row["id"],
            "path": row["path"],
            "filename": row["filename"],
            "mime_type": row["mime_type"],
            "size_bytes": int(row["size_bytes"]),
            "project": row["project"],
            "kind": row["kind"],
        }

    def ack_media(self, instance, media_id, status, *, chat_path=None):
        if not isinstance(media_id, str) or not re.fullmatch(r"med_[0-9a-f]{24}", media_id):
            raise Problem("invalid_request", "Invalid media attachment ID.")
        if status not in ("attached", "dismissed"):
            raise Problem("invalid_request", "Invalid media status.")
        with self.tx() as db:
            if chat_path is not None:
                cur = db.execute(
                    "UPDATE media_attachments SET status=? WHERE id=? AND instance=? AND chat_path=?",
                    (status, media_id, instance, chat_path),
                )
            else:
                cur = db.execute(
                    "UPDATE media_attachments SET status=? WHERE id=? AND instance=?",
                    (status, media_id, instance),
                )
            if cur.rowcount == 0:
                raise Problem("not_found", "Media attachment not found.")
        return {"id": media_id, "status": status}

    def purge_expired_media(self):
        now = time.time()
        with self.tx() as db:
            db.execute(
                "DELETE FROM media_attachments WHERE expires_at<=? OR (status<>'pending' AND created_at<=?)",
                (now, now - 3600),
            )

    def activity(self, cursor):
        bound = self.cursor_bound(cursor, directory=self.directory)
        with self.read_tx() as db:
            rows = db.execute(
                """SELECT a.*,coalesce(d.label,c.label) AS label FROM activity a JOIN connection_display c ON c.id=a.cid
                LEFT JOIN approval_display d ON d.id=a.aid
                WHERE seq<? ORDER BY seq DESC LIMIT 31""",
                (bound,),
            ).fetchall()
        return {
            "items": [
                {
                    "id": str(r["seq"]),
                    "approvalId": r["aid"],
                    "connectionId": r["cid"],
                    "source": r["label"],
                    "projectId": r["project"],
                    "action": r["action"],
                    "status": r["status"],
                    "createdAt": stamp(r["created"]),
                    "summary": r["summary"],
                    "log": r["log"],
                }
                for r in rows[:30]
            ],
            "nextCursor": str(rows[29]["seq"]) if len(rows) > 30 else None,
        }
