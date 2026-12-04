"""Stage, measure and activate target changes and publish dashboard snapshots."""

import fcntl
import hashlib
import ipaddress
import json
import math
import os
import re
import signal
import sys
import subprocess
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from contextlib import closing
from itertools import islice
from pathlib import Path
from threading import Thread
from tempfile import TemporaryDirectory

import settings
import catalog
import monitor
from auth import require_session, require_viewer

TARGETS = settings.CONFIG / "Targets"
PERL = Path(__file__).with_name("inventory.pl")
HEADER = re.compile(r"^(\++)[ \t]*([A-Za-z0-9_-]+)[ \t]*(?:#.*)?$")
PORTABLE_ADDRESS = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?")
TRACE_INTERVAL_FALLBACK = 600
CATALOG = settings.RUNTIME / "target-catalog.json"
INCLUDE = re.compile(r"^[ \t]*@include[ \t]+([^#\r\n]+)", re.M)


def schema(connection):
    connection.execute("""CREATE TABLE IF NOT EXISTS target_changes (
        id INTEGER PRIMARY KEY CHECK (id = 1), pending TEXT, applied TEXT,
        base_digest TEXT, request TEXT, state TEXT, message TEXT, measurements TEXT
    )""")
    connection.execute("INSERT OR IGNORE INTO target_changes (id, state) VALUES (1, 'idle')")
    catalog.schema(connection)
    connection.commit()


def row(connection):
    connection.row_factory = settings.sqlite3.Row
    return connection.execute("SELECT * FROM target_changes WHERE id = 1").fetchone()


def digest():
    parts = [settings.MASTER] + [settings.CONFIG / name for name in (
        "General", "pathnames", "Database", "Probes", "Targets", "Alerts", "Slaves", "Presentation",
    )]
    hashed = hashlib.sha256()
    for file in parts:
        if file.is_file():
            hashed.update(file.name.encode() + b"\0" + file.read_bytes() + b"\0")
    runtime = settings.runtime()
    hashed.update(str(runtime.get("test_interval") or runtime.get("trace_interval")).encode())
    return hashed.hexdigest()


def candidate_master(directory, proposed):
    target_file = directory / "Targets"
    target_file.write_text(proposed)
    master = settings.MASTER.read_text()
    pattern = rf"^(@include[ \t]+){re.escape(str(TARGETS))}(?=[ \t]*$)"
    output, count = re.subn(pattern, lambda match: match[1] + str(target_file), master, flags=re.M)
    if count != 1:
        raise ValueError("This installation does not use the standard editable Targets include.")
    file = directory / "config"
    file.write_text(output)
    return file


def perl(mode, master, temporary, timeout=15):
    command = ["/usr/bin/perl", "-I", "/usr/share/smokeping", str(PERL), mode, str(master), str(temporary)]
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True) as process:
        try:
            output, _ = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.communicate()
            raise
        if process.returncode:
            raise ValueError("SmokePing could not validate or measure the proposed configuration.")
    return json.loads(output)


def ids_by_line(text):
    parents = []
    result = {}
    for i, line in enumerate(text.splitlines()):
        match = HEADER.fullmatch(line.strip())
        if match:
            level = len(match[1])
            parents[level - 1:] = [match[2]]
            result[".".join(parents)] = i
    return result


def normalize_address(value):
    if not isinstance(value, str):
        raise ValueError("Enter a hostname or IP address.")
    value = value.strip()
    try:
        address = ipaddress.ip_address(value)
        if "%" in value:
            raise ValueError("Scoped IP addresses are unsupported.")
        return str(address)
    except ValueError:
        try:
            hostname = value.rstrip(".").encode("idna").decode().lower()
        except UnicodeError as exc:
            raise ValueError("Enter a valid hostname or IP address.") from exc
        if not hostname or len(hostname) > 253 or not all(
            PORTABLE_ADDRESS.fullmatch(part) for part in hostname.split(".")
        ):
            raise ValueError("Enter a valid hostname or IP address.")
        if all(part.isdigit() for part in hostname.split(".")):
            raise ValueError("Enter a valid IP address.")
        return hostname


def request_data(data):
    if not isinstance(data, dict):
        raise ValueError("Expected a host.")
    action = data.get("action", "create")
    if action not in ("create", "edit", "delete"):
        raise ValueError("Choose a host action.")
    item = {"action": action}
    if action != "create":
        item["id"] = catalog.group_id(data.get("id"))
    if action == "delete":
        return item
    item["name"] = catalog.name_value(data.get("name"))
    item["address"] = normalize_address(data.get("address"))
    item["groups"] = data.get("groups", [])
    try:
        ipv6 = ipaddress.ip_address(item["address"]).version == 6
    except ValueError:
        ipv6 = data.get("ipv6") is True
    item["probe"] = "FPing6" if ipv6 else "FPing"
    return item


def line_range(positions, id, size):
    start = positions[id]
    end = min((value for value in positions.values() if value > start), default=size)
    return start, end


def replace_property(lines, key, value):
    pattern = re.compile(rf"^([ \t]*{key}[ \t]*=[ \t]*)(.*)$")
    for index, line in enumerate(lines):
        if pattern.fullmatch(line):
            if line.rstrip().endswith("\\"):
                raise ValueError("This multiline SmokePing setting needs to be edited in the configuration file.")
            lines[index] = f"{key} = {value}"
            return
    lines.append(f"{key} = {value}")


def has_rrd(target):
    path = settings.DATA.joinpath(*target.split("."))
    return path.with_suffix(".rrd").exists() or any(path.parent.glob(f"{path.name}~*.rrd*"))


def render_host(text, inventory, item, reserved):
    positions = ids_by_line(text)
    by_id = {entry["id"]: entry for entry in inventory}
    action = item["action"]
    lines = text.splitlines()
    if action == "create":
        for entry in inventory:
            if entry["kind"] == "host" and entry["address"].lower().rstrip(".") == item["address"]:
                raise ValueError("This address already belongs to a host. Edit its groups from Hosts.")
        stem = re.sub(r"[^A-Za-z0-9_-]+", "-", item["name"]).strip("-_").lower() or "host"
        id = stem
        suffix = 2
        while id in positions or id in by_id or id in reserved or has_rrd(id):
            id = f"{stem}-{suffix}"
            suffix += 1
        lines.extend(("", f"+ {id}", f"menu = {item['name']}", f"title = {item['name']}",
                      f"probe = {item['probe']}", f"host = {item['address']}"))
        return "\n".join(lines) + "\n", id, True

    id = item["id"]
    existing = by_id.get(id)
    if not existing or existing["kind"] != "host" or id not in positions:
        raise ValueError("This host is defined outside the editable Targets file.")
    start, end = line_range(positions, id, len(lines))
    own = lines[start:end]
    if any(line.lstrip().startswith("@include") for line in own):
        raise ValueError("This host uses a configuration include and must be changed there.")
    if action == "delete":
        if any(child.startswith(id + ".") for child in positions.keys() | by_id.keys()):
            raise ValueError("This host contains child entries. Edit the configuration directly to remove it.")
        del lines[start:end]
        return "\n".join(lines) + "\n", id, False

    changed_address = item["address"] != existing["address"]
    if not changed_address and item["name"] == existing["name"]:
        return text, id, False
    if changed_address:
        if not existing["address"] or existing["address"].startswith("DYNAMIC"):
            raise ValueError("Edit this dynamic or aggregate address in the SmokePing configuration.")
        if existing["probe"] in ("FPing", "FPing6") and existing["probe"] != item["probe"]:
            raise ValueError("Changing IP family requires a new host so the existing probe and history stay together.")
        if any(entry["id"] != id and entry["address"].lower().rstrip(".") == item["address"] for entry in inventory):
            raise ValueError("This address already belongs to a host.")
        replace_property(own, "host", item["address"])
    if item["name"] != existing["name"]:
        replace_property(own, "menu", item["name"])
        replace_property(own, "title", item["name"])
    lines[start:end] = own
    return "\n".join(lines) + "\n", id, changed_address


def measure(master, directory, inventory, trace_interval=None):
    import history

    runtime = settings.runtime()
    trace_interval = runtime.get("test_interval") or trace_interval or runtime.get("trace_interval", TRACE_INTERVAL_FALLBACK // 60) * 60
    addresses = [entry["address"] for entry in inventory if history.HOST.fullmatch(entry["address"])]
    start = time.monotonic()
    with ThreadPoolExecutor(max_workers=4) as traces, ThreadPoolExecutor(max_workers=1) as ping:
        ping_work = ping.submit(perl, "probe", master, directory, 300)
        remaining = iter(addresses)
        work = {traces.submit(history.trace, address) for address in islice(remaining, 4)}
        trace_timed_out = False
        while work:
            budget = max(0, trace_interval - 5 - (time.monotonic() - start))
            finished, work = wait(work, timeout=budget, return_when=FIRST_COMPLETED)
            if not finished:
                trace_timed_out = True
                for pending in work:
                    pending.cancel()
                break
            for result in finished:
                result.result()
                address = next(remaining, None)
                if address is not None:
                    if time.monotonic() - start >= trace_interval - 5:
                        trace_timed_out = True
                    else:
                        work.add(traces.submit(history.trace, address))
        trace_seconds = time.monotonic() - start
        try:
            probes = ping_work.result()
        except subprocess.TimeoutExpired as error:
            raise ValueError("The ping preflight timed out before all probes could be measured.") from error
    checks = [*probes, {"label": "Traceroute", "seconds": trace_seconds, "interval": trace_interval}]
    if trace_timed_out:
        checks[-1]["seconds"] = max(trace_seconds, trace_interval - 4.99)
        checks[-1]["incomplete"] = True
    for check in checks:
        check["required"] = math.ceil(check["seconds"] + 5)
    return checks


def active_inventory(connection):
    inventory = parse_active()
    groups = catalog.references(connection, inventory)
    steps = monitor.target_index()
    hosts = [entry | {"step": steps.get(entry["id"], {}).get("step")}
             for entry in inventory if entry["kind"] == "host"]
    return {"groups": groups, "hosts": hosts}


def file_marker(file):
    try:
        info = file.stat()
        return info.st_ino, info.st_mtime_ns, info.st_size
    except OSError:
        return None


def configuration_revision(previous):
    if previous and all(file_marker(path) == marker for path, marker in previous.items()):
        return previous
    seen = {}
    pending = [settings.MASTER]
    while pending:
        file = Path(os.path.abspath(pending.pop()))
        if file in seen:
            continue
        try:
            seen[file] = file_marker(file)
            for name in INCLUDE.findall(file.read_text()):
                included = Path(name.strip().strip("\"'"))
                pending.append(included if included.is_absolute() else file.parent / included)
        except OSError:
            seen[file] = None
    return seen


def refresh_catalog(connection, regenerate_index=False):
    with CATALOG.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if regenerate_index:
            result = subprocess.run(
                ["/usr/bin/perl", "-I", "/usr/share/smokeping", "/defaults/export-targets.pl"],
                check=True, capture_output=True, text=True, timeout=15,
            )
            json.loads(result.stdout)
            settings.atomic_write(settings.RUNTIME / "target-index.json", result.stdout, 0o644)
        data = active_inventory(connection)
        data["version"] = hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
        body = json.dumps(data, sort_keys=True, ensure_ascii=False)
        if not CATALOG.is_file() or CATALOG.read_text() != body:
            settings.atomic_write(CATALOG, body, 0o644)
        return data


def respond_catalog():
    try:
        body = CATALOG.read_text()
        data = json.loads(body)
    except (OSError, ValueError):
        with closing(settings.connect()) as connection:
            data = refresh_catalog(connection)
        body = json.dumps(data, sort_keys=True, ensure_ascii=False)
    etag = '"' + data["version"] + '"'
    validators = os.getenv("HTTP_IF_NONE_MATCH", "").split(",")
    matched = any(value.strip().removeprefix("W/") in (etag, "*") for value in validators)
    status = "304 Not Modified" if matched else "200 OK"
    sys.stdout.write(f"Status: {status}\r\nContent-Type: application/json\r\n"
                     f"ETag: {etag}\r\nCache-Control: private, no-cache\r\n\r\n")
    if not matched:
        sys.stdout.write(body)


def progress(record):
    return {
        "state": record["state"], "pending": record["pending"] is not None, "message": record["message"],
        "measurements": json.loads(record["measurements"] or "[]"),
    }


def maintain_snapshots():
    native = None
    groups = None
    cache = {}
    while True:
        try:
            revision = configuration_revision(native)
            with closing(settings.connect()) as connection:
                memberships = tuple(connection.execute("SELECT * FROM admin_groups ORDER BY id")) + tuple(
                    connection.execute("SELECT * FROM host_groups ORDER BY host"))
                if revision != native or memberships != groups:
                    refresh_catalog(connection, regenerate_index=revision != native)
                    native, groups = revision, memberships
        except (OSError, ValueError, settings.sqlite3.Error, subprocess.SubprocessError):
            pass  # keep serving the last valid native inventory
        try:
            monitor.refresh_snapshot(cache)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass  # keep the previous completed measurement snapshot
        time.sleep(3)


def inventory_response(connection, record):
    pending = record["pending"]
    config = pending if pending is not None else TARGETS.read_text()
    positions = ids_by_line(config)
    with TemporaryDirectory() as scope:
        storage = Path(scope)
        master = candidate_master(storage, pending) if pending is not None else settings.MASTER
        inventory = perl("inventory", master, storage)
    active = {item["id"]: item for item in parse_active()} if pending is not None else {}
    groups = catalog.references(connection, inventory, include_pending=True)
    changes = dict(connection.execute("SELECT host, remove_host FROM pending_host_groups"))
    hosts = [{
        **entry, "editable": entry["id"] in positions and bool(entry["address"]),
        "pending": entry["id"] in changes or (pending is not None and entry["id"] not in active),
    } for entry in inventory if entry["kind"] == "host"]
    removed = [active[id] | {"pending": True, "removed": True, "groups": []}
               for id, remove in changes.items() if remove and id in active]
    monitored = monitor.target_index()
    now = int(time.time())
    snapshot = monitor.snapshot()
    for host in [*hosts, *removed]:
        target = monitored.get(host["id"])
        host["monitoring"] = monitor.status(target, now, snapshot) if target and target["address"] else None
    return {
        "timezone": settings.runtime().get("timezone", "Etc/UTC"),
        "items": [*groups, *hosts, *removed], "groups": groups, "hosts": hosts,
        **progress(record),
    }


def parse_active():
    with TemporaryDirectory() as scope:
        return perl("inventory", settings.MASTER, Path(scope))


def enqueue(data):
    item = request_data(data)
    with closing(settings.connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        settings.guard_rebuild(connection)
        record = row(connection)
        if record["state"] in {"queued", "checking"}:
            raise ValueError("A capacity check is already running. Wait for its result.")
        connection.execute(
            "UPDATE target_changes SET state = 'queued', request = ?, message = NULL, measurements = NULL WHERE id = 1",
            (settings.encode(item),),
        )


def discard():
    with closing(settings.connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        if row(connection)["state"] in {"queued", "checking"}:
            raise ValueError("Wait for the capacity check to finish before discarding changes.")
        connection.execute("DELETE FROM pending_host_groups")
        connection.execute(
            "UPDATE target_changes SET pending = NULL, base_digest = NULL, state = 'idle', "
            "message = 'Pending target changes discarded.', measurements = NULL, request = NULL WHERE id = 1"
        )


def process(record):
    checks = []
    try:
        base = digest()
        if record["pending"] is not None and record["base_digest"] != base:
            raise ValueError("SmokePing configuration changed since the last save. Apply or resolve the pending changes first.")
        text = record["pending"] if record["pending"] is not None else TARGETS.read_text()
        item = json.loads(record["request"])
        if "action" not in item:
            if item.get("kind") != "host":
                raise ValueError("Submit this group again from the Groups menu.")
            item = item | {"action": "create", "groups": [item["parent"]] if item["parent"] else []}
        with TemporaryDirectory() as scope:
            temporary = Path(scope)
            master = candidate_master(temporary, text)
            inventory = perl("inventory", master, temporary)
            with closing(settings.connect()) as connection:
                reserved = {entry[0] for entry in connection.execute(
                    "SELECT id FROM retired_hosts UNION SELECT host FROM pending_host_groups WHERE remove_host = 1"
                )}
                if "groups" in item:
                    item["groups"] = catalog.selected_groups(item["groups"], catalog.group_rows(connection, inventory))
            proposed, host, requires_measurement = render_host(text, inventory, item, reserved)
            updated = candidate_master(temporary, proposed)
            proposed_inventory = perl("inventory", updated, temporary)
            if requires_measurement:
                checks = measure(updated, temporary, proposed_inventory)
                if any(check["required"] > check["interval"] for check in checks):
                    raise ValueError("This host would leave less than five seconds of headroom in a monitoring interval.")
        if digest() != base:
            raise ValueError("SmokePing configuration changed during the check. Try again.")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        with closing(settings.connect()) as connection, connection:
            connection.execute(
                "UPDATE target_changes SET state = 'rejected', message = ?, measurements = ?, request = NULL WHERE id = 1",
                (str(error), settings.encode(checks)),
            )
    else:
        with closing(settings.connect()) as connection, connection:
            if item["action"] == "edit" and proposed == text and record["pending"] is None:
                catalog.store_memberships(connection, host, item["groups"])
                connection.execute(
                    "UPDATE target_changes SET state = 'idle', message = 'Host groups saved.', request = NULL WHERE id = 1"
                )
                return
            catalog.stage_host(connection, host, item)
            connection.execute(
                "UPDATE target_changes SET state = 'saved', pending = ?, base_digest = ?, "
                "message = ?, measurements = ?, request = NULL WHERE id = 1",
                (proposed, base, "Saved. Restart SmokePing to apply the target changes.", settings.encode(checks)),
            )


def apply_pending():
    with closing(settings.connect()) as connection:
        schema(connection)
        record = row(connection)
        if record["pending"] is None:
            return
        try:
            current = TARGETS.read_text()
            if record["pending"] != current:
                if record["base_digest"] != digest():
                    raise ValueError("SmokePing configuration changed. Pending targets were not applied.")
                with TemporaryDirectory() as scope:
                    directory = Path(scope)
                    perl("inventory", candidate_master(directory, record["pending"]), directory)
                settings.atomic_write(TARGETS, record["pending"], TARGETS.stat().st_mode & 0o777)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            with connection:
                connection.execute("UPDATE target_changes SET state = 'rejected', message = ? WHERE id = 1", (str(error),))
        else:
            with connection:
                catalog.activate_hosts(connection)
                connection.execute(
                    "UPDATE target_changes SET state = CASE WHEN state IN ('queued', 'checking') THEN state ELSE 'idle' END, "
                    "applied = pending, pending = NULL, base_digest = NULL, "
                    "message = 'Target changes are active.' WHERE id = 1"
                )


def worker():
    with (settings.STATE / "target-worker.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with closing(settings.connect()) as connection, connection:
            connection.execute("UPDATE target_changes SET state = 'queued' WHERE state = 'checking'")
        Thread(target=maintain_snapshots, daemon=True).start()
        while True:
            with closing(settings.connect()) as connection, connection:
                connection.execute("BEGIN IMMEDIATE")
                record = row(connection)
                if record["state"] == "queued":
                    connection.execute("UPDATE target_changes SET state = 'checking' WHERE id = 1")
            if record["state"] == "queued":
                process(record)
            time.sleep(1)


def cgi_main():
    try:
        method = os.getenv("REQUEST_METHOD", "GET")
        if method == "POST":
            data = settings.authorized_request()
            if isinstance(data, dict) and data.get("action") == "discard":
                discard()
                settings.respond("200 OK", {"state": "idle"})
            elif isinstance(data, dict) and data.get("kind") in ("group", "reference"):
                with closing(settings.connect()) as connection:
                    with connection:
                        connection.execute("BEGIN IMMEDIATE")
                        inventory = parse_active()
                        handler = catalog.change_group if data["kind"] == "group" else catalog.change_reference
                        message = handler(connection, data, inventory)
                    try:
                        refresh_catalog(connection)
                    except (OSError, ValueError, subprocess.SubprocessError):
                        pass  # the snapshot worker retries from the committed membership rows
                settings.respond("200 OK", {"message": message})
            else:
                enqueue(data)
                settings.respond("202 Accepted", {"state": "queued"})
        elif method == "GET":
            active_only = os.getenv("QUERY_STRING") == "active=1"
            if active_only:
                require_viewer()
                respond_catalog()
                return
            require_session()
            with closing(settings.connect()) as connection:
                if os.getenv("QUERY_STRING") == "progress=1":
                    settings.respond("200 OK", progress(row(connection)))
                else:
                    settings.respond("200 OK", inventory_response(connection, row(connection)))
        else:
            settings.respond("405 Method Not Allowed", {"error": "Unsupported request."})
    except settings.RequestError as error:
        settings.respond(error.status, {"error": str(error)})
    except (ValueError, subprocess.SubprocessError) as error:
        settings.respond("400 Bad Request", {"error": str(error)})
    except (OSError, settings.sqlite3.Error):
        settings.respond("503 Service Unavailable", {"error": "Target settings are temporarily unavailable."})


if __name__ == "__main__":
    sys.path.insert(0, "/usr/local/lib/smokeping-trace")
    if sys.argv[1:] == ["apply"]:
        apply_pending()
    else:
        worker()
