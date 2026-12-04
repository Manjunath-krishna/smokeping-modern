"""Validate desired settings and apply collector configuration at startup."""

import json
import os
import re
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

CONFIG = Path("/config")
DATA = Path("/data")
STATE = CONFIG / ".smokeping-admin"
RUNTIME = Path("/run/smokeping-admin")
MASTER = Path("/etc/smokeping/config")
DATABASE = CONFIG / "Database"
FIELDS = ("timezone", "ping_interval", "ping_count", "trace_interval", "retention", "asn")
ASSIGNMENTS = {"ping_interval": "step", "ping_count": "pings"}


def connect():
    return sqlite3.connect(STATE / "settings.sqlite3", timeout=5)


def atomic_write(path, text, mode=0o600):
    with NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(text)
            file.flush()
            os.fchmod(file.fileno(), mode)
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def encode(value):
    return json.dumps(value, ensure_ascii=False)


def prepare_state():
    STATE.mkdir(mode=0o700, exist_ok=True)
    with closing(connect()) as connection, connection:
        connection.execute("""
            CREATE TABLE IF NOT EXISTS settings (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                desired TEXT,
                active TEXT,
                error TEXT
            )
        """)
        connection.execute("INSERT OR IGNORE INTO settings (id) VALUES (1)")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS rrd_rebuild (
                id INTEGER PRIMARY KEY CHECK (id = 1), job TEXT NOT NULL,
                state TEXT NOT NULL
            )
        """)

        connection.execute("""
            CREATE TABLE IF NOT EXISTS rrd_archives (
                id TEXT PRIMARY KEY,
                old_interval INTEGER NOT NULL,
                new_interval INTEGER NOT NULL
            )
        """)


def read_settings(connection):
    desired, active, error = connection.execute(
        "SELECT desired, active, error FROM settings WHERE id = 1"
    ).fetchone()
    return (json.loads(desired) if desired else None, json.loads(active) if active else None, error)


def database_assignments(text):
    lines = text.splitlines(keepends=True)
    result = {}
    for field, key in ASSIGNMENTS.items():
        pattern = re.compile(rf"^([ \t]*{key}[ \t]*=[ \t]*)([0-9]+)(?=[ \t]*(?:#|$))")
        matches = [(index, match) for index, line in enumerate(lines) if (match := pattern.match(line))]
        if len(matches) != 1:
            raise ValueError("The Database file needs one plain step and pings setting for admin editing.")
        result[field] = matches[0]
    return lines, result


def timing_defaults():
    _, assignments = database_assignments(DATABASE.read_text())
    return {field: int(match[2]) for field, (_, match) in assignments.items()}


def can_manage_timing():
    try:
        master = MASTER.read_text()
        return (
            len(re.findall(rf"^@include\s+{re.escape(str(DATABASE))}\s*$", master, re.M)) == 1
            and re.search(r"^datadir\s*=\s*/data[ \t]*(?:#.*)?$", (CONFIG / "pathnames").read_text(), re.M)
            and not (os.getenv("MASTER_URL") or (RUNTIME / "remote-master").exists())
        )
    except OSError:
        return False


def can_edit_timing():
    return can_manage_timing() and not any(DATA.rglob("*.rrd")) and not any(DATA.rglob("*.rrd.disabled"))


def guard_rebuild(connection):
    if connection.execute(
        "SELECT 1 FROM rrd_rebuild WHERE state IN ('queued', 'running', 'recovery')"
    ).fetchone():
        raise ValueError("Finish or cancel the RRD rebuild before changing this configuration.")


def valid_timezone(timezone):
    if not isinstance(timezone, str) or not re.fullmatch(r"[A-Za-z0-9_+./-]{1,96}", timezone):
        raise ValueError("Enter an IANA timezone such as Asia/Kolkata.")
    try:
        ZoneInfo(timezone)
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError("Choose a valid IANA timezone such as Asia/Kolkata.") from exc
    return timezone


def defaults():
    try:
        timing = timing_defaults()
    except (OSError, ValueError):
        timing = {"ping_interval": 300, "ping_count": 20}
    try:
        timezone = valid_timezone(os.getenv("TZ", "Etc/UTC"))
    except ValueError:
        timezone = "Etc/UTC"
    return {
        **timing,
        "timezone": timezone,
        "trace_interval": int(os.getenv("TRACEROUTE_INTERVAL_MINUTES", "10")),
        "retention": int(os.getenv("TRACEROUTE_RETENTION_DAYS", "30")),
        "asn": None,
        "peeringdb_key": "",
    }


def runtime():
    try:
        return json.loads((RUNTIME / "settings.json").read_text())
    except (OSError, ValueError):
        return {}


def public_view(settings):
    result = {field: settings.get(field) for field in FIELDS}
    result["has_peeringdb_key"] = bool(settings.get("peeringdb_key"))
    return result


def status(connection):
    desired, active, error = read_settings(connection)
    effective = active or defaults()
    return {
        "settings": public_view(desired or effective),
        "active": public_view(effective),
        "configured": active is not None,
        "pending": desired is not None and desired != active,
        "timing_locked": not can_edit_timing(),
        "test_interval": runtime().get("test_interval"),
        "error": error,
    }


def number(data, key, minimum, maximum):
    value = data.get(key)
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{key.replace('_', ' ').capitalize()} must be between {minimum} and {maximum}.")
    return value


def validate(data, previous):
    if not isinstance(data, dict):
        raise ValueError("Expected a settings object.")
    timezone = valid_timezone(data.get("timezone"))

    if can_edit_timing():
        timing = {"ping_interval": number(data, "ping_interval", 5, 86400),
                  "ping_count": number(data, "ping_count", 3, 100)}
    else:
        current = defaults()
        timing = {field: current[field] for field in ASSIGNMENTS}
        if any(data.get(field) != value for field, value in timing.items()):
            raise ValueError("Ping timing is locked to preserve existing RRD history or custom configuration.")
    trace_interval = number(data, "trace_interval", 5, 10)
    retention = number(data, "retention", 30, 60)
    if trace_interval not in (5, 10) or retention not in (30, 60):
        raise ValueError("Choose one of the available traceroute intervals and retention periods.")
    asn = number(data, "asn", 1, 4294967295) if data.get("asn") is not None else None
    key = data.get("peeringdb_key", "")
    if not isinstance(key, str) or (key and not re.fullmatch(r"[!-~]{1,512}", key)):
        raise ValueError("Enter a PeeringDB API key without spaces.")
    if not key and not data.get("clear_peeringdb_key"):
        key = previous.get("peeringdb_key", "")
    return {
        **timing, "timezone": timezone, "trace_interval": trace_interval, "retention": retention,
        "asn": asn, "peeringdb_key": key,
    }


def render_timing(original, values):
    lines, assignments = database_assignments(original)
    for field, (index, match) in assignments.items():
        start, end = match.span(2)
        lines[index] = lines[index][:start] + str(values[field]) + lines[index][end:]
    return "".join(lines)


def master_with_database(database):
    pattern = rf"^(@include[ \t]+){re.escape(str(DATABASE))}(?=[ \t]*$)"
    result, matches = re.subn(pattern, lambda match: match[1] + str(database), MASTER.read_text(), flags=re.M)
    if matches != 1:
        raise ValueError("SmokePing's Database include could not be replaced.")
    return result


def apply_timing(settings):
    if not can_edit_timing():
        current = defaults()
        if any(settings[field] != current[field] for field in ASSIGNMENTS):
            raise ValueError("Ping timing changed after setup was saved. Existing RRD history was preserved.")
        return
    original = DATABASE.read_text()
    candidate = render_timing(original, settings)
    if candidate == original:
        return
    with NamedTemporaryFile(mode="w", dir=CONFIG) as database, NamedTemporaryFile(mode="w", dir=CONFIG) as master:
        database.write(candidate)
        database.flush()
        master.write(master_with_database(database.name))
        master.flush()
        validation = subprocess.run(
            ["/usr/sbin/smokeping", "--check", f"--config={master.name}"],
            check=False, capture_output=True, timeout=30,
        )
        if validation.returncode:
            raise ValueError("SmokePing rejected the proposed Database settings.")
    atomic_write(DATABASE, candidate, DATABASE.stat().st_mode & 0o777)


def save_settings(connection, data):
    import targets

    desired, active, _ = read_settings(connection)
    current = active or defaults()
    saved = validate(data, desired or current)
    guard_rebuild(connection)
    needs_check = active is None or any(
        saved[field] < current[field] for field in ("ping_interval", "trace_interval")
    ) or saved["ping_count"] > current["ping_count"]
    before = None
    if needs_check:
        record = targets.row(connection)
        if record["pending"] is not None or record["state"] in ("queued", "checking"):
            raise ValueError("Apply or discard pending host changes before tightening the monitoring schedule.")
        before = targets.digest()
        with TemporaryDirectory() as scope:
            directory = Path(scope)
            database = directory / "Database"
            database.write_text(render_timing(DATABASE.read_text(), saved))
            master = directory / "config"
            master.write_text(master_with_database(database))
            inventory = targets.perl("inventory", master, directory)
            if any(entry["kind"] == "host" for entry in inventory):
                checks = targets.measure(master, directory, inventory, saved["trace_interval"] * 60)
                for check in checks:
                    if check["required"] > check["interval"]:
                        raise ValueError(f"{check['label']} needs at least {check['required']} seconds including "
                                         "the five-second margin. Increase the interval and try again.")
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        guard_rebuild(connection)
        if read_settings(connection)[:2] != (desired, active):
            raise ValueError("Settings changed during this check. Reload and try again.")
        if before is not None:
            record = targets.row(connection)
            if before != targets.digest() or record["pending"] is not None or record["state"] in ("queued", "checking"):
                raise ValueError("The host configuration changed during this check. Try again.")
        connection.execute("UPDATE settings SET desired = ?, error = NULL WHERE id = 1", (encode(saved),))


def bootstrap():
    prepare_state()
    (RUNTIME / "collector-ready").unlink(missing_ok=True)
    (RUNTIME / "remote-master").unlink(missing_ok=True)
    if os.getenv("MASTER_URL"):
        atomic_write(RUNTIME / "remote-master", "1")
    with closing(connect()) as connection, connection:
        desired, active, error = read_settings(connection)
        if desired is None and active is None and can_edit_timing():
            # First install already has valid package defaults and a configured timezone.
            active = defaults()
            connection.execute("UPDATE settings SET active = ?, desired = ? WHERE id = 1",
                               (encode(active), encode(active)))
            desired = active
        if desired is not None and desired != active:
            try:
                apply_timing(desired)
            except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
                error = str(exc) if isinstance(exc, ValueError) else "Unable to validate or write SmokePing settings."
                connection.execute("UPDATE settings SET error = ? WHERE id = 1", (error,))
            else:
                active = desired
                connection.execute("UPDATE settings SET active = ?, error = NULL WHERE id = 1", (encode(active),))
    effective = active or defaults()
    # An existing collector keeps running while its admin settings are filled in.
    waiting = active is None and can_edit_timing()
    test_interval = 30 if os.getenv("TRACEROUTE_TEST_INTERVAL_SECONDS") == "30" else None
    atomic_write(RUNTIME / "settings.json", encode({
        "test_interval": test_interval, "waiting": waiting,
        "network_name": os.getenv("SMOKEPING_NETWORK_NAME", "").strip(),
        "probe_location": os.getenv("SMOKEPING_PROBE_LOCATION", "").strip(),
        **public_view(effective),
    }))
    atomic_write(RUNTIME / "timezone", effective["timezone"] + "\n", 0o640)
    if not waiting:
        (RUNTIME / "collector-ready").touch()


def respond(code, payload):
    print(f"Status: {code}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n")
    print(encode(payload))


class RequestError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def authorized_request():
    from auth import require_session, verify_origin

    require_session()
    verify_origin()
    return request_json()


def request_json():
    if os.getenv("HTTP_X_SMOKEPING_ADMIN") != "1":
        raise RequestError("403 Forbidden", "Invalid admin request.")
    media_type = os.getenv("CONTENT_TYPE", "").partition(";")[0].strip().lower()
    if media_type != "application/json":
        raise RequestError("415 Unsupported Media Type", "Expected JSON.")
    length = int(os.getenv("CONTENT_LENGTH", "0"))
    if not 0 < length <= 8192:
        raise ValueError("Invalid settings request size.")
    body = sys.stdin.buffer.read(length)
    if len(body) != length:
        raise ValueError("Incomplete JSON request.")
    return json.loads(body)


def cgi_main():
    from auth import configured_origin, require_session, save_origin

    try:
        with closing(connect()) as connection:
            method = os.getenv("REQUEST_METHOD", "GET")
            if method == "GET":
                require_session()
                result = status(connection)
                result["sign_in_origin"] = configured_origin()
                result["origin_managed"] = bool(os.getenv("SMOKEPING_PUBLIC_ORIGIN"))
                result["timezones"] = sorted(available_timezones())
                if not result["configured"] and not result["pending"]:
                    settings = public_view(runtime())
                    result["active"] = result["settings"] = settings
                respond("200 OK", result)
                return
            if method != "POST":
                respond("405 Method Not Allowed", {"error": "Unsupported request."})
                return
            data = authorized_request()
            if isinstance(data, dict) and data.get("action") == "save-origin":
                respond("200 OK", {"sign_in_origin": save_origin(data.get("origin"))})
                return
            save_settings(connection, data)
            respond("200 OK", status(connection))
    except RequestError as exc:
        respond(exc.status, {"error": str(exc)})
    except (ValueError, UnicodeError) as exc:
        respond("400 Bad Request", {"error": str(exc) if not isinstance(exc, UnicodeError) else "Invalid settings."})
    except (OSError, sqlite3.Error, subprocess.SubprocessError):
        respond("503 Service Unavailable", {"error": "Admin settings are temporarily unavailable."})


if __name__ == "__main__":
    bootstrap()
