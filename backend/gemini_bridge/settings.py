"""Owner configuration and service state live outside the source tree."""
import json
import os
import sys
from contextlib import contextmanager
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit

DEFAULT_PORT = 47645


def state_dir():
    value = os.environ.get("GEMINI_BRIDGE_STATE_DIR")
    if value:
        return Path(value).expanduser().resolve()
    if os.name == "nt":
        return Path(os.environ["LOCALAPPDATA"]) / "GeminiBridge"
    if sys.platform == "darwin":
        return Path.home() / "Library/Application Support/Gemini Bridge"
    return Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state") / "gemini-bridge"


def read_json(path, default):
    try:
        with path.open(encoding="utf-8") as source:
            return json.load(source)
    except FileNotFoundError:
        return default


def write_json(path, data):
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
        temporary = Path(out.name)
        try:
            json.dump(data, out, ensure_ascii=False, indent=2)
            out.write("\n")
            out.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


LOCAL_SETTINGS_FILE = "local_settings.json"


def is_drive_root(value) -> bool:
    if isinstance(value, str) and value.startswith("ssh://"):
        return False
    path = Path(value)
    if not (path.is_absolute() and path == Path(path.anchor)):
        return False
    if os.name == "nt":
        from .platform_files import is_network_path
        if is_network_path(path):
            return False
    return True


def drive_roots_override() -> bool | None:
    override = os.environ.get("GEMINI_BRIDGE_ALLOW_DRIVE_ROOTS")
    if override is None:
        return None
    return override.strip().lower() in {"1", "true", "yes", "on"}


def drive_roots_allowed(directory=None) -> bool:
    """Only an explicit opt-in can enable whole-disk access."""
    override = drive_roots_override()
    return override if override is not None else stored_drive_roots_allowed(directory)


def stored_drive_roots_allowed(directory) -> bool:
    root = Path(directory) if directory is not None else state_dir()
    try:
        data = read_json(root / LOCAL_SETTINGS_FILE, {})
    except (OSError, ValueError, RecursionError):
        return False
    return isinstance(data, dict) and data.get("allow_drive_roots") is True


def set_drive_roots_allowed(directory, allowed: bool) -> bool:
    if type(allowed) is not bool:
        raise ValueError("allowed must be a boolean")
    override = drive_roots_override()
    if override is not None:
        return override
    directory = Path(directory)
    path = directory / LOCAL_SETTINGS_FILE
    # The service owns bridge.lock for its entire lifetime; live settings
    # updates must serialize with other writers, not the running service.
    with state_lock(directory, name="local_settings.lock", blocking=True):
        data = read_json(path, {})
        if not isinstance(data, dict):
            raise ValueError("Invalid local_settings.json")
        data["allow_drive_roots"] = allowed
        write_json(path, data)
    return allowed


@contextmanager
def state_lock(directory, *, name="bridge.lock", blocking=False):
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (directory / name).open("a") as lock:
        try:
            if os.name == "nt":
                import msvcrt
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK if blocking else msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if blocking or (os.name != "nt" and not isinstance(exc, BlockingIOError)):
                raise
            raise ValueError("Cannot acquire the instance lock. Stop the running Gemini Bridge service first.") from exc
        yield


def port_number(value=None):
    port = int(value if value is not None else os.environ.get("GEMINI_BRIDGE_PORT", DEFAULT_PORT))
    if not 1024 <= port <= 65535:
        raise ValueError("Port must be between 1024 and 65535.")
    return port


def validate_origin(value, port):
    origin = value.rstrip("/") if value else f"http://127.0.0.1:{port}"
    url = urlsplit(origin)
    if (url.scheme != "https" and origin != f"http://127.0.0.1:{port}") or (
        not url.hostname or url.path or url.query or url.fragment or url.username or url.password
    ):
        raise ValueError("Use an HTTPS origin without an additional path, or the local loopback URL.")
    return origin
