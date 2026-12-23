"""Read the current MCP instance's live signal without polling the full dashboard."""

from contextlib import closing
from pathlib import Path
import re
import sqlite3
import time

from .settings import read_json


# Only these authored phrases reach the taskbar. Keep the verb separate so
# progress, completion and approval never imply that an operation succeeded.
_ACTIONS = {
    "run_command": ("执行", "一条命令", "Running a command", "Ran a command"),
    "run_task": ("运行", "一个任务", "Running a task", "Ran a task"),
    "read_image": ("查看", "一张图像", "Viewing an image", "Viewed an image"),
    "read_video": ("查看", "一段视频", "Viewing a video", "Viewed a video"),
    "read_file": ("读取", "一个文件", "Reading a file", "Read a file"),
    "read_project_files": ("读取", "项目文件", "Reading files", "Read files"),
    "apply_patch": ("修改", "一个文件", "Editing a file", "Edited a file"),
    "patch_project_files": ("修改", "项目文件", "Editing files", "Edited files"),
    "write_project_files": ("写入", "项目文件", "Writing files", "Wrote files"),
    "delete_file": ("删除", "一个文件", "Deleting a file", "Deleted a file"),
    "search_files": ("搜索", "项目文件", "Searching files", "Searched files"),
    "list_directory": ("查看", "一个目录", "Browsing a folder", "Viewed a folder"),
    "create_directory": ("创建", "一个目录", "Creating a folder", "Created a folder"),
    "window_screenshot": ("截取", "窗口画面", "Capturing a window", "Captured a window"),
    "list_windows": ("查看", "窗口列表", "Listing windows", "Listed windows"),
    "inspect_audio": ("检查", "音频文件", "Checking audio", "Checked audio"),
    "git_read": ("查看", "仓库信息", "Reading repository", "Checked repository"),
    "git_exec": ("执行", "一条命令", "Running a command", "Ran a command"),
}
_ACTIONS["read_lines"] = _ACTIONS["read_file"]
_ACTIONS["write_file"] = _ACTIONS["apply_patch"]
_OTHER = ("执行", "一项操作", "Working", "Completed an action")
_SECRET = re.compile(
    r"token|password|passwd|secret|authorization|bearer|api[-_]?key|private[-_]?key|"
    r"gh[pousr]_|sk-|[a-z0-9_-]{32,}|[?=&:@]|[\x00-\x1f\u202a-\u202e\u2066-\u2069]",
    re.I,
)
_FILE_ACTIONS = {
    "apply_patch",
    "read_lines",
    "read_file",
    "read_image",
    "read_video",
    "read_project_files",
    "write_file",
    "write_project_files",
    "patch_project_files",
    "delete_file",
    "list_directory",
    "inspect_audio",
    "create_directory",
}


def _safe(value):
    text = str(value or "").strip()
    return "" if _SECRET.search(text) else text[:80]


def _detail(action, summary):
    # A shell line, query, window title or URL may contain arbitrary secrets.
    # Show the command name or file basename, never the raw arguments.
    summary = str(summary or "").strip()
    hint = ""
    if action == "run_command":
        name = summary.split(maxsplit=1)[0] if summary else ""
        if re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_.-]{0,23}", name):
            hint = _safe(name)
    elif action in ("git_read", "git_exec"):
        sub = summary.split(maxsplit=1)[0] if summary else ""
        if re.fullmatch("[a-z-]{1,20}", sub):
            hint = _safe("git " + sub)
    elif action in _FILE_ACTIONS and "://" not in summary:
        hint = _safe(summary.replace("\\", "/").rsplit("/", 1)[-1])
    return " · ".join(filter(None, (_safe(action), hint)))


def _signal(zh, status, action, summary, project):
    verb, obj, running, done = _ACTIONS.get(action, _OTHER)
    if zh:
        label = {
            "running": f"正在{verb}{obj}",
            "success": f"{verb}了{obj}",
            "failed": f"{verb}{obj}未完成",
            "pending": f"待审批 · {verb}{obj}",
        }[status]
    else:
        label = {
            "running": running,
            "success": done,
            "failed": "Action failed",
            "pending": "Approval needed",
        }[status]
    return {
        "status": status, "label": label, "detail": _detail(action, summary), "project": _safe(project),
        "high": action in {"delete", "delete_file", "push", "git_exec", "power", "shutdown_pc", "suspend_pc"},
    }


class IslandActivity:
    def __init__(self, directory: Path):
        self.connected = False
        self.runtime = directory / "runtime.json"
        self.uri = (directory / "control.sqlite3").resolve().as_uri() + "?mode=ro"

    def sample(self, zh: bool, pending: dict | None = None) -> dict | None:
        if pending:
            targets = pending.get("targets") or []
            detail = pending.get("command") or (targets[0] if targets else "")
            signal = _signal(zh, "pending", pending.get("action"), detail, pending.get("projectId"))
            signal["source"] = pending.get("source") or ""
            signal["high"] |= pending.get("risk") == "high"
            return signal
        try:
            runtime = read_json(self.runtime, {})
            instance = runtime.get("origin") if isinstance(runtime, dict) else None
            if not instance:
                self.connected = False
                return None
            # One snapshot, no history/log scan. Filtering by the actual finish
            # timestamp also prevents replaying stale calls after a UI restart.
            with closing(sqlite3.connect(self.uri, uri=True, timeout=0.03)) as db:
                self.connected = db.execute(
                    "SELECT 1 FROM connected_links WHERE instance=? LIMIT 1", (instance,)
                ).fetchone() is not None
                row = db.execute(
                    """WITH latest AS (
                        SELECT id,action,summary,project,'running' AS status,started AS ts,0 AS priority,
                               cid,chat_path,started FROM active_tool_calls WHERE instance=?
                        UNION ALL
                        SELECT id,action,summary,project,status,finished,1,cid,chat_path,started
                        FROM last_tool_calls WHERE instance=? AND finished BETWEEN ? AND ?
                        ORDER BY priority,ts DESC LIMIT 1
                    )
                    SELECT a.id,a.action,a.summary,a.project,a.status,a.ts,a.started,
                           coalesce(nullif(n.name,''),'#'||n.id,c.label,'')
                    FROM latest a LEFT JOIN connection_display c ON c.id=a.cid
                    LEFT JOIN chat_sessions s ON s.cid=a.cid AND s.chat_path=a.chat_path
                    LEFT JOIN session_names n ON n.token=s.token""",
                    (instance, instance, time.time() - 5, time.time()),
                ).fetchone()
        except (OSError, ValueError, sqlite3.Error):
            return None
        if row is None:
            return None
        call_id, action, summary, project, result, timestamp, started, source = row
        status = {"running": "running", "succeeded": "success", "pending": "pending"}.get(result, "failed")
        signal = {**_signal(zh, status, action, summary, project), "id": call_id, "source": source}
        if started is not None and status in ("success", "failed"):
            signal["duration"] = max(0, timestamp - started)
        return signal
