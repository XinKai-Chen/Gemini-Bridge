"""Persistent OpenSSH transport and JSON-Lines RPC client for SSH workspaces."""
import base64
import hashlib
import json
import logging
import os
from pathlib import Path, PurePosixPath
import queue
import re
import shlex
import shutil
import subprocess
import threading
import time
import uuid

log = logging.getLogger(__name__)

_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$")
_USER_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$")
_PYTHON_RE = re.compile(r"^[A-Za-z0-9_./+-]{1,128}$")
_SAFE_SEGMENT_RE = re.compile(r"[^a-zA-Z0-9_-]+")

_ERROR_MAP = {
    "PermissionError": PermissionError,
    "FileNotFoundError": FileNotFoundError,
    "FileExistsError": FileExistsError,
    "NotADirectoryError": NotADirectoryError,
    "IsADirectoryError": IsADirectoryError,
    "ValueError": ValueError,
    "TimeoutError": TimeoutError,
    "OSError": OSError,
}


def is_ssh_spec(spec) -> bool:
    return isinstance(spec, dict) and spec.get("kind") == "ssh" and isinstance(spec.get("ssh"), dict)


def is_ssh_uri(value) -> bool:
    return isinstance(value, str) and value.startswith("ssh://")


def validate_ssh_config(
    host: str,
    remote_root: str,
    *,
    user: str | None = None,
    port: int | None = None,
    python_bin: str = "python3",
) -> dict:
    """Validate and normalize an SSH workspace descriptor (strict anti-injection)."""
    if not isinstance(host, str):
        raise ValueError("SSH host must be a string.")
    cleaned_host = host.strip()
    if "@" in cleaned_host and user is None:
        inferred_user, cleaned_host = cleaned_host.split("@", 1)
        user = inferred_user.strip() or None
    if not cleaned_host or cleaned_host.startswith("-") or not _HOST_RE.fullmatch(cleaned_host):
        raise ValueError(f"Invalid SSH host or ~/.ssh/config alias: {host!r}")
    cleaned_user = None
    if user is not None and str(user).strip():
        cleaned_user = str(user).strip()
        if cleaned_user.startswith("-") or not _USER_RE.fullmatch(cleaned_user):
            raise ValueError(f"Invalid SSH username: {user!r}")
    cleaned_port = None
    if port is not None:
        if type(port) is not int or not (1 <= port <= 65535):
            raise ValueError("SSH port must be an integer between 1 and 65535.")
        cleaned_port = port
    if not isinstance(remote_root, str) or not remote_root.strip():
        raise ValueError("Remote path is required.")
    raw_root = remote_root.strip()
    if "\x00" in raw_root or "\n" in raw_root or "\r" in raw_root or len(raw_root) > 4096:
        raise ValueError("Invalid remote path.")
    posix = PurePosixPath(raw_root)
    if not posix.is_absolute() or ".." in posix.parts:
        raise ValueError("Remote path must be an absolute POSIX path without '..' segments (e.g. /home/user/repo).")
    norm_root = posix.as_posix()
    if norm_root != "/":
        norm_root = norm_root.rstrip("/")
    py = (python_bin or "python3").strip()
    if py.startswith("-") or not _PYTHON_RE.fullmatch(py):
        raise ValueError(f"Invalid remote python executable: {python_bin!r}")
    return {
        "host": cleaned_host,
        "remote_root": norm_root,
        "user": cleaned_user,
        "port": cleaned_port,
        "python": py,
    }


def ssh_authority(spec_or_cfg: dict) -> str:
    cfg = spec_or_cfg["ssh"] if is_ssh_spec(spec_or_cfg) else spec_or_cfg
    host = cfg["host"]
    user = cfg.get("user")
    port = cfg.get("port")
    prefix = f"{user}@" if user else ""
    suffix = f":{port}" if port else ""
    return f"{prefix}{host}{suffix}"


def ssh_uri(spec_or_cfg: dict, remote_path: str | None = None) -> str:
    cfg = spec_or_cfg["ssh"] if is_ssh_spec(spec_or_cfg) else spec_or_cfg
    path = remote_path if remote_path is not None else cfg["remote_root"]
    norm = PurePosixPath(path).as_posix()
    if not norm.startswith("/"):
        norm = "/" + norm
    return f"ssh://{ssh_authority(cfg)}{norm}"


def parse_ssh_uri(uri: str) -> tuple[str, str] | None:
    if not is_ssh_uri(uri):
        return None
    rest = uri[len("ssh://"):]
    slash = rest.find("/")
    if slash <= 0:
        return None
    return rest[:slash], rest[slash:]


def ssh_workspace_name(host: str, remote_root: str) -> str:
    leaf = PurePosixPath(remote_root).name
    base = _SAFE_SEGMENT_RE.sub("-", leaf or host).strip("-")
    if not base:
        base = "ssh-" + hashlib.sha256(f"{host}:{remote_root}".encode()).hexdigest()[:8]
    return base[:64]


def normalize_remote_path(remote_root: str, value: str, *, allow_git: bool = False) -> str:
    """Resolve and constrain a caller-supplied path inside remote_root without local FS access."""
    if not isinstance(value, str) or "\x00" in value or "\n" in value or "\r" in value:
        raise ValueError("Invalid remote path.")
    raw = value.strip() or "."
    parsed = parse_ssh_uri(raw)
    if parsed is not None:
        raw = parsed[1]
        if not remote_root.startswith("/") and raw.startswith("/"):
            raw = raw[1:]
    raw = raw.replace("\\", "/")
    root = PurePosixPath(remote_root)
    rel_or_abs = PurePosixPath(raw)
    is_drive_abs = (not remote_root.startswith("/")) and len(raw) >= 3 and raw[1] == ":" and raw[2] == "/"
    if rel_or_abs.is_absolute() or is_drive_abs:
        parts = []
        for part in rel_or_abs.parts:
            if part == "..":
                raise PermissionError("Path must stay in the selected remote checkout.")
            if part not in ("", "."):
                parts.append(part)
        candidate = PurePosixPath(*parts) if parts else PurePosixPath("/")
    else:
        if any(part == ".." for part in rel_or_abs.parts):
            raise PermissionError("Path must stay in the selected remote checkout.")
        candidate = root.joinpath(*[p for p in rel_or_abs.parts if p not in ("", ".")])
    try:
        rel = candidate.relative_to(root)
    except ValueError as exc:
        raise PermissionError("Path must stay in the selected remote checkout.") from exc
    if not allow_git and any(part.lower() == ".git" for part in rel.parts):
        raise PermissionError("Git metadata is not a project document.")
    return candidate.as_posix()


def find_ssh_binary() -> str:
    configured = os.environ.get("GEMINI_SSH_BIN")
    if configured:
        found = shutil.which(configured)
        if found:
            return found
    found = shutil.which("ssh")
    if found:
        return found
    if os.name == "nt":
        candidate = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "OpenSSH" / "ssh.exe"
        if candidate.is_file():
            return str(candidate)
    raise FileNotFoundError("OpenSSH client (`ssh`) was not found. Install OpenSSH or set GEMINI_SSH_BIN.")


def _agent_source() -> tuple[bytes, str]:
    raw = Path(__file__).with_name("remote_agent.py").read_bytes()
    return raw, hashlib.sha256(raw).hexdigest()[:12]


def _build_ssh_argv(cfg: dict, agent_hash: str) -> list[str]:
    ssh_bin = find_ssh_binary()
    target = f"{cfg['user']}@{cfg['host']}" if cfg.get("user") else cfg["host"]
    argv = [
        ssh_bin,
        "-T",
        "-o", "BatchMode=yes",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        "-o", "ConnectTimeout=10",
        "-o", "StrictHostKeyChecking=accept-new",
    ]
    if cfg.get("port"):
        argv.extend(["-p", str(cfg["port"])])
    py = cfg.get("python") or "python3"
    bootstrap = (
        "import base64,hashlib,os,pathlib,sys,tempfile;"
        f"h={agent_hash!r};"
        "root=pathlib.Path(os.environ.get('XDG_STATE_HOME') or (pathlib.Path.home()/'.local/state'))/'gemini-bridge-remote';"
        "p=root/f'agent-{h}.py';"
        "\ntry:\n"
        " root.mkdir(mode=0o700,parents=True,exist_ok=True)\n"
        "except OSError:\n"
        " root=pathlib.Path(tempfile.gettempdir())/f'gemini-bridge-remote-{os.getuid()}';root.mkdir(mode=0o700,parents=True,exist_ok=True);p=root/f'agent-{h}.py'\n"
        "if not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest()[:12]!=h:\n"
        " sys.stdout.write('NEED_AGENT\\n');sys.stdout.flush();"
        " raw=base64.b64decode(sys.stdin.readline().strip());"
        " assert hashlib.sha256(raw).hexdigest()[:12]==h,'agent hash mismatch';"
        " tmp=p.with_suffix(f'.tmp.{os.getpid()}');tmp.write_bytes(raw);os.chmod(tmp,0o600);os.replace(tmp,p)\n"
        "else:\n"
        " sys.stdout.write('HAVE_AGENT\\n');sys.stdout.flush()\n"
        "exec(compile(p.read_text('utf-8'),str(p),'exec'),{'__name__':'__main__','__file__':str(p)})"
    )
    encoded = base64.b64encode(bootstrap.encode("utf-8")).decode("ascii")
    # OpenSSH passes a command line to the remote shell. Keep Python's source
    # newlines out of that command line, and quote the one-line loader for sh.
    loader = f"import base64; exec(base64.b64decode({encoded!r}))"
    remote_cmd = f"{shlex.quote(py)} -u -c {shlex.quote(loader)}"
    argv.extend(["--", target, remote_cmd])
    return argv


class SshConnection:
    """Thread-safe multiplexed JSON-Lines RPC session over a single OpenSSH stdio tunnel."""

    def __init__(self, cfg: dict, *, spawn_fn=None):
        self.cfg = dict(cfg)
        self._spawn_fn = spawn_fn
        self._proc = None
        self._write_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._pending: dict[str, queue.Queue] = {}
        self._stderr_lines: list[str] = []
        self._reader_thread = None
        self._stderr_thread = None
        self._alive = False

    def _spawn(self):
        agent_bytes, agent_hash = _agent_source()
        if self._spawn_fn is not None:
            proc, needs_handshake = self._spawn_fn(self.cfg, agent_bytes, agent_hash)
        else:
            argv = _build_ssh_argv(self.cfg, agent_hash)
            kwargs = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}
            proc = subprocess.Popen(
                argv,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                **kwargs,
            )
            needs_handshake = True

        self._proc = proc
        self._stderr_lines = []
        self._stderr_thread = threading.Thread(target=self._drain_stderr, args=(proc.stderr,), daemon=True)
        self._stderr_thread.start()

        if needs_handshake:
            first = proc.stdout.readline()
            if not first:
                err = self._collect_stderr(proc)
                self._terminate_proc(proc)
                raise ConnectionError(f"SSH connection to {ssh_authority(self.cfg)} failed: {err}")
            marker = first.strip()
            if marker == "NEED_AGENT":
                proc.stdin.write(base64.b64encode(agent_bytes).decode("ascii") + "\n")
                proc.stdin.flush()
            elif marker != "HAVE_AGENT":
                err = self._collect_stderr(proc)
                self._terminate_proc(proc)
                raise ConnectionError(f"Unexpected SSH bootstrap output from {ssh_authority(self.cfg)}: {marker!r} ({err})")

        ready_line = proc.stdout.readline()
        if not ready_line:
            err = self._collect_stderr(proc)
            self._terminate_proc(proc)
            raise ConnectionError(f"Remote agent did not start on {ssh_authority(self.cfg)}: {err}")
        try:
            ready_msg = json.loads(ready_line)
        except ValueError as exc:
            err = self._collect_stderr(proc)
            self._terminate_proc(proc)
            raise ConnectionError(f"Invalid remote agent handshake from {ssh_authority(self.cfg)}: {ready_line[:160]} ({err})") from exc
        if ready_msg.get("event") != "ready":
            self._terminate_proc(proc)
            raise ConnectionError(f"Remote agent rejected handshake: {ready_msg}")

        self._alive = True
        self._reader_thread = threading.Thread(target=self._read_loop, args=(proc,), daemon=True)
        self._reader_thread.start()

    def _drain_stderr(self, stream):
        if stream is None:
            return
        try:
            for line in stream:
                cleaned = line.strip()
                if cleaned:
                    self._stderr_lines.append(cleaned)
                    if len(self._stderr_lines) > 40:
                        del self._stderr_lines[:-40]
        except Exception:
            pass

    def _collect_stderr(self, proc) -> str:
        try:
            proc.wait(timeout=1.0)
        except Exception:
            pass
        time.sleep(0.05)
        text = " | ".join(self._stderr_lines[-5:]).strip()
        return text or f"exit code {proc.poll()}"

    @staticmethod
    def _terminate_proc(proc):
        for stream in (proc.stdin,):
            try:
                if stream:
                    stream.close()
            except Exception:
                pass
        try:
            proc.terminate()
            proc.wait(timeout=1.5)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=1.0)
            except Exception:
                pass
        for stream in (proc.stdout, proc.stderr):
            try:
                if stream:
                    stream.close()
            except Exception:
                pass

    def _read_loop(self, proc):
        try:
            for line in proc.stdout:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except ValueError:
                    continue
                req_id = msg.get("id")
                with self._state_lock:
                    waiter = self._pending.pop(req_id, None)
                if waiter is not None:
                    waiter.put(msg)
        finally:
            err = " | ".join(self._stderr_lines[-3:]).strip() or "SSH connection closed"
            with self._state_lock:
                self._alive = False
                pending = list(self._pending.values())
                self._pending.clear()
            for waiter in pending:
                waiter.put({"ok": False, "error": {"type": "ConnectionError", "message": err}})

    def ensure_connected(self):
        with self._state_lock:
            if self._alive and self._proc is not None and self._proc.poll() is None:
                return
            old = self._proc
            self._proc = None
            self._alive = False
        if old is not None:
            self._terminate_proc(old)
        with self._state_lock:
            if not (self._alive and self._proc is not None and self._proc.poll() is None):
                self._spawn()

    def call(self, op: str, params: dict, *, timeout: float = 30.0, retry_on_disconnect: bool = False):
        attempts = 2 if retry_on_disconnect else 1
        last_exc = None
        for attempt in range(attempts):
            self.ensure_connected()
            req_id = uuid.uuid4().hex[:12]
            waiter: queue.Queue = queue.Queue(maxsize=1)
            with self._state_lock:
                if not self._alive or self._proc is None:
                    raise ConnectionError(f"SSH connection to {ssh_authority(self.cfg)} is closed.")
                self._pending[req_id] = waiter
                proc = self._proc
            payload = json.dumps({"id": req_id, "op": op, "params": params}, ensure_ascii=False, separators=(",", ":")) + "\n"
            try:
                with self._write_lock:
                    proc.stdin.write(payload)
                    proc.stdin.flush()
            except OSError as exc:
                with self._state_lock:
                    self._pending.pop(req_id, None)
                    self._alive = False
                last_exc = ConnectionError(f"Failed sending RPC {op} over SSH: {exc}")
                if attempt + 1 < attempts:
                    continue
                raise last_exc from exc
            try:
                reply = waiter.get(timeout=timeout)
            except queue.Empty as exc:
                with self._state_lock:
                    self._pending.pop(req_id, None)
                raise TimeoutError(f"Remote SSH call {op!r} timed out after {timeout}s.") from exc
            if reply.get("ok"):
                return reply.get("result")
            err = reply.get("error") or {}
            err_type = err.get("type", "RuntimeError")
            err_msg = err.get("message", "Remote SSH operation failed.")
            if err_type == "ConnectionError":
                last_exc = ConnectionError(err_msg)
                if attempt + 1 < attempts:
                    continue
                raise last_exc
            exc_cls = _ERROR_MAP.get(err_type, RuntimeError)
            raise exc_cls(err_msg)
        raise last_exc or ConnectionError("SSH call failed.")

    def close(self):
        with self._state_lock:
            proc = self._proc
            self._proc = None
            self._alive = False
        if proc is not None:
            try:
                with self._write_lock:
                    proc.stdin.write(json.dumps({"id": "bye", "op": "shutdown"}) + "\n")
                    proc.stdin.flush()
            except Exception:
                pass
            self._terminate_proc(proc)


class SshManager:
    """Pool of persistent SSH connections keyed by (host, user, port, python)."""

    def __init__(self, *, spawn_fn=None):
        self._spawn_fn = spawn_fn
        self._lock = threading.Lock()
        self._conns: dict[tuple, SshConnection] = {}

    @staticmethod
    def _key(cfg: dict) -> tuple:
        return (cfg["host"], cfg.get("user"), cfg.get("port"), cfg.get("python") or "python3")

    def connection(self, spec_or_cfg: dict) -> SshConnection:
        cfg = spec_or_cfg["ssh"] if is_ssh_spec(spec_or_cfg) else spec_or_cfg
        key = self._key(cfg)
        with self._lock:
            conn = self._conns.get(key)
            if conn is None:
                conn = SshConnection(cfg, spawn_fn=self._spawn_fn)
                self._conns[key] = conn
            return conn

    def call(
        self,
        spec_or_cfg: dict,
        op: str,
        params: dict | None = None,
        *,
        timeout: float = 30.0,
        retry_on_disconnect: bool = False,
    ):
        cfg = spec_or_cfg["ssh"] if is_ssh_spec(spec_or_cfg) else spec_or_cfg
        payload = dict(params or {})
        payload.setdefault("checkout", cfg["remote_root"])
        return self.connection(cfg).call(op, payload, timeout=timeout, retry_on_disconnect=retry_on_disconnect)

    def probe(self, spec_or_cfg: dict, *, timeout: float = 20.0) -> dict:
        cfg = spec_or_cfg["ssh"] if is_ssh_spec(spec_or_cfg) else spec_or_cfg
        return self.connection(cfg).call(
            "probe", {"remote_root": cfg["remote_root"]}, timeout=timeout, retry_on_disconnect=True
        )

    def close_all(self):
        with self._lock:
            conns = list(self._conns.values())
            self._conns.clear()
        for conn in conns:
            try:
                conn.close()
            except Exception:
                pass
