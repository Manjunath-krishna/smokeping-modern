import fcntl
import hashlib
import ipaddress
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from itertools import groupby, zip_longest
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs

import enrichment

DATA = Path("/data")
TARGET_INDEX = Path("/usr/share/webapps/smokeping/js/target-index.json")
RUNTIME_SETTINGS = Path("/run/smokeping-admin/settings.json")
TARGET_ID = re.compile(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*")
HOST = re.compile(r"[A-Za-z0-9:][A-Za-z0-9_.:%-]{0,252}")
HOP = re.compile(r"^\s*(\d+)\s+(\S+)(?:\s+([\d.]+)\s+ms)?(.*)$")
DESTINATION = re.compile(r"^traceroute to (?:\S+ \(([^)]+)\)|(\S+))")
COLLECTOR = "SmokePing container"
HISTORY_PAGE = 50
PERIOD_PAGE = 20
OVERVIEW_CHECK_LIMIT = 2000
INCIDENT_WINDOW = 900
MANUAL_QUEUE_LIMIT = 8
MANUAL_REQUESTS_PER_MINUTE = 12
MANUAL_TARGET_COOLDOWN = 30
CLEANUP_BATCH = 1000
TRACE_METRICS = RUNTIME_SETTINGS.with_name("trace-metrics.json")

SCHEMA = """
CREATE TABLE IF NOT EXISTS routes (
    id INTEGER PRIMARY KEY,
    target TEXT NOT NULL,
    address TEXT NOT NULL,
    destination TEXT,
    hops TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    UNIQUE (target, fingerprint)
);
CREATE TABLE IF NOT EXISTS checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target TEXT NOT NULL,
    at INTEGER NOT NULL,
    route_id INTEGER REFERENCES routes(id),
    status TEXT NOT NULL,
    timings TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS checks_target_id ON checks(target, id DESC);
CREATE INDEX IF NOT EXISTS checks_target_time ON checks(target, at, id) WHERE route_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS checks_age ON checks(at);
CREATE INDEX IF NOT EXISTS checks_route ON checks(route_id);
CREATE TABLE IF NOT EXISTS observed_addresses (
    address TEXT PRIMARY KEY, last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS addresses_recent ON observed_addresses(last_seen DESC);
CREATE TABLE IF NOT EXISTS enrichment_progress (
    id INTEGER PRIMARY KEY CHECK (id=1), route INTEGER NOT NULL, complete INTEGER NOT NULL
);
INSERT OR IGNORE INTO enrichment_progress VALUES (1,0,0);
CREATE TABLE IF NOT EXISTS manual_runs (
    target TEXT NOT NULL, requested_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
    target TEXT PRIMARY KEY,
    requested_at INTEGER NOT NULL
);
"""


def database():
    connection = sqlite3.connect(DATA / "traceroute.sqlite3", timeout=5)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def initialize():
    with closing(database()) as connection:
        connection.execute("PRAGMA auto_vacuum = INCREMENTAL")
        connection.execute("PRAGMA journal_mode = WAL")
        connection.executescript(SCHEMA)


def configured_targets():
    try:
        data = json.loads(TARGET_INDEX.read_text())
    except (OSError, ValueError):
        return {}
    return {
        target["id"]: target["address"]
        for target in data
        if TARGET_ID.fullmatch(target["id"]) and HOST.fullmatch(target["address"])
    }


def numeric_address(value):
    try:
        return str(ipaddress.ip_address(value.rstrip(",")))
    except ValueError:
        return None


def parse_trace(output):
    destination, hops, timings = None, [], []
    reached = False
    for line in output.splitlines():
        header = DESTINATION.match(line)
        if header:
            destination = numeric_address(header[1] or header[2])
            continue
        match = HOP.match(line)
        if not match or not len(hops) < int(match[1]) <= 24:
            continue
        while len(hops) < int(match[1]) - 1:
            hops.append(None)
            timings.append(None)
        address = numeric_address(match[2])
        hops.append(address)
        timings.append(float(match[3]) if address and match[3] else None)
        if address and address == destination and "!" not in match[4]:
            reached = True
    return destination, hops, timings, reached


def trace(address):
    output = ""
    try:
        result = subprocess.run(
            ["/usr/bin/traceroute", "-n", "-q", "1", "-w", "1", "-m", "24", "--", address],
            capture_output=True, text=True, timeout=30,
            env={**os.environ, "LC_ALL": "C"},
        )
        output = result.stdout or ""
        if not output and result.returncode:
            return None, [], [], "failed"
    except subprocess.TimeoutExpired as error:
        output = (error.stdout or b"").decode(errors="replace")
    except OSError:
        return None, [], [], "failed"

    destination, hops, timings, reached = parse_trace(output)
    return destination, hops, timings, "reached" if reached else "partial" if hops else "failed"


def store_check(target, address, at, result):
    destination, hops, timings, status = result
    with closing(database()) as connection, connection:
        route_id = None
        if hops:
            payload = json.dumps([address, destination, hops], separators=(",", ":"))
            fingerprint = hashlib.sha256(payload.encode()).hexdigest()
            connection.execute(
                "INSERT INTO routes (target, address, destination, hops, fingerprint) "
                "VALUES (?, ?, ?, ?, ?) ON CONFLICT(target, fingerprint) DO NOTHING",
                (target, address, destination, json.dumps(hops), fingerprint),
            )
            connection.executemany(
                "INSERT INTO observed_addresses VALUES (?,?) ON CONFLICT(address) DO UPDATE "
                "SET last_seen=excluded.last_seen WHERE excluded.last_seen-observed_addresses.last_seen>=3600",
                [(hop, at) for hop in set(hops) if hop],
            )
            route_id = connection.execute(
                "SELECT id FROM routes WHERE target = ? AND fingerprint = ?", (target, fingerprint),
            ).fetchone()["id"]
        connection.execute(
            "INSERT INTO checks (target, at, route_id, status, timings) VALUES (?, ?, ?, ?, ?)",
            (target, at, route_id, status, json.dumps(timings)),
        )
        connection.execute("DELETE FROM requests WHERE target = ?", (target,))


def cleanup(retention, now):
    cutoff = now - retention * 86400
    with closing(database()) as connection, connection:
        expired = connection.execute(
            "SELECT id,route_id FROM checks WHERE at < ? ORDER BY at LIMIT ?", (cutoff, CLEANUP_BATCH),
        ).fetchall()
        connection.executemany("DELETE FROM checks WHERE id = ?", [(row["id"],) for row in expired])
        connection.executemany(
            "DELETE FROM routes WHERE id=? AND NOT EXISTS (SELECT 1 FROM checks WHERE route_id=?)",
            [(id, id) for id in {row["route_id"] for row in expired if row["route_id"] is not None}],
        )
        connection.execute("DELETE FROM requests WHERE requested_at < ?", (now - 86400,))
        connection.execute(
            "DELETE FROM observed_addresses WHERE address IN "
            "(SELECT address FROM observed_addresses WHERE last_seen < ? LIMIT ?)", (cutoff, CLEANUP_BATCH),
        )
    with closing(database()) as connection:
        connection.execute("PRAGMA incremental_vacuum(256)")
    return len(expired) == CLEANUP_BATCH


def settings_value(name, options, default):
    value = os.getenv(name, str(default))
    if value not in {str(option) for option in options}:
        raise ValueError(f"{name} must be one of {options}")
    return int(value)


def collect(target, address, at):
    store_check(target, address, at, trace(address))


def active_settings():
    try:
        return json.loads(RUNTIME_SETTINGS.read_text())
    except (OSError, ValueError):
        return {}


def backfill_addresses(now):
    with closing(database()) as connection, connection:
        last, complete = connection.execute("SELECT route,complete FROM enrichment_progress WHERE id=1").fetchone()
        if complete:
            return True
        routes = connection.execute("SELECT id,hops FROM routes WHERE id>? ORDER BY id LIMIT 256", (last,)).fetchall()
        connection.executemany(
            "INSERT OR IGNORE INTO observed_addresses VALUES (?,?)",
            ((hop, now) for row in routes for hop in json.loads(row["hops"]) if hop),
        )
        complete = len(routes) < 256
        connection.execute("UPDATE enrichment_progress SET route=?,complete=? WHERE id=1",
                           (routes[-1]["id"] if routes else last, complete))
        return complete


def observed_hops():
    with closing(database()) as connection:
        return [row[0] for row in connection.execute(
            "SELECT address FROM observed_addresses ORDER BY last_seen DESC LIMIT 4096"
        )]


def schedule():
    active = active_settings()
    if active:
        interval = active["test_interval"] or active["trace_interval"] * 60
        retention = active["retention"]
    else:
        interval = 60 * settings_value("TRACEROUTE_INTERVAL_MINUTES", (5, 10), 10)
        if os.getenv("TRACEROUTE_TEST_INTERVAL_SECONDS"):
            interval = settings_value("TRACEROUTE_TEST_INTERVAL_SECONDS", (30,), 30)
        retention = settings_value("TRACEROUTE_RETENTION_DAYS", (30, 60), 30)
    due, running = {}, {}
    next_cleanup = 0
    next_metrics = 0
    skipped = 0
    backfilled = False
    with (DATA / ".traceroute-worker.lock").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        initialize()
        Thread(target=enrichment.maintain, args=(observed_hops,), daemon=True).start()
        with ThreadPoolExecutor(max_workers=4) as workers:
            while True:
                now = int(time.time())
                if not backfilled:
                    backfilled = backfill_addresses(now)
                if now >= next_cleanup:
                    next_cleanup = now + (30 if cleanup(retention, now) else 3600)
                for target, job in list(running.items()):
                    if job.done():
                        job.result()
                        del running[target]
                targets = configured_targets()
                due = {target: when for target, when in due.items() if target in targets}
                for target in targets:
                    offset = int.from_bytes(hashlib.sha256(target.encode()).digest()[:4], "big") % interval
                    due.setdefault(target, now + (offset - now) % interval)
                with closing(database()) as connection:
                    requested = [
                        row["target"] for row in connection.execute(
                            "SELECT target FROM requests ORDER BY requested_at"
                        ) if row["target"] in targets
                    ]
                ready = dict.fromkeys(requested + sorted(
                    (target for target, when in due.items() if when <= now), key=due.get,
                ))
                if now >= next_metrics:
                    report = {"scheduler_delay_seconds": max(0, now - min(due.values(), default=now)),
                              "overdue_targets": sum(t <= now for t in due.values()), "manual_queue": len(requested),
                              "skipped_cycles": skipped, "retention_days": retention, "running": len(running)}
                    staged = TRACE_METRICS.with_suffix(".tmp")
                    try:
                        staged.write_text(json.dumps(report))
                        staged.replace(TRACE_METRICS)
                    except OSError:
                        pass
                    next_metrics = now + 15
                for target in ready:
                    if len(running) >= 4:
                        break
                    if target in running:
                        continue
                    if due[target] <= now:
                        missed = (now - due[target]) // interval
                        skipped += missed
                        due[target] += (missed + 1) * interval
                    running[target] = workers.submit(collect, target, targets[target], now)
                time.sleep(2)


PREVIOUS_ROUTE = """
    SELECT previous.id FROM checks AS previous
    WHERE previous.target = current.target AND previous.route_id IS NOT NULL
      AND (previous.at, previous.id) < (current.at, current.id)
    ORDER BY previous.at DESC, previous.id DESC LIMIT 1
"""


def changed_positions(before, after):
    return [index for index, (old, new) in enumerate(zip_longest(before, after), 1) if old != new]


def recent_route_changes(connection, start, end, target=None, targets=None):
    target_filter = "AND target = ?" if target is not None else ""
    params = (start, end, target, OVERVIEW_CHECK_LIMIT) if target is not None else (start, end, OVERVIEW_CHECK_LIMIT)
    if targets is not None:
        target_filter = "AND target IN (SELECT value FROM json_each(?))"
        params = (start, end, json.dumps(list(targets)), OVERVIEW_CHECK_LIMIT)
    rows = connection.execute(f"""
        WITH candidates AS (
            SELECT id, target, at, route_id FROM checks
            WHERE at BETWEEN ? AND ? AND route_id IS NOT NULL {target_filter}
            ORDER BY at DESC, id DESC LIMIT ?
        )
        SELECT current.id, current.target, current.at, older.hops AS before, newer.hops AS after,
               older.destination AS old_destination, newer.destination AS new_destination
        FROM candidates AS current
        JOIN checks AS previous ON previous.id = ({PREVIOUS_ROUTE})
        JOIN routes AS older ON older.id = previous.route_id
        JOIN routes AS newer ON newer.id = current.route_id AND newer.id != older.id
        ORDER BY current.at DESC, current.id DESC
    """, params)
    changes = []
    for row in rows:
        before, after = json.loads(row["before"]), json.loads(row["after"])
        hops = changed_positions(before, after)
        labels = []
        if destination_changed(row["old_destination"], row["new_destination"]):
            labels.append("Destination IP changed")
        kinds = set()
        for index in hops:
            old = before[index - 1] if index <= len(before) else None
            new = after[index - 1] if index <= len(after) else None
            kinds.add("Responding IP changed" if old and new else "Reply gained" if new else "Reply lost")
        labels.extend(label for label in ("Responding IP changed", "Reply gained", "Reply lost") if label in kinds)
        if hops or destination_changed(row["old_destination"], row["new_destination"]):
            changes.append({"target": row["target"], "at": row["at"], "check": row["id"], "hops": hops, "observations": labels})
    return changes


def destination_changed(before, after):
    return bool(before and after and before != after)


def path_measurements(target, previous_at, current_at):
    from measurements import graph_measurements

    def window(start, end):
        result = {"start": start, "end": end}
        if start >= time.time():
            return result
        try:
            data = graph_measurements(target, {"start": start, "end": end}, False, "median")
            if data.get("resolution", end - start + 1) <= end - start:
                for key in ("loss_percent", "latency_ms", "loss_intervals", "latency_intervals", "samples"):
                    result[key] = data[key]
        except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError):
            pass
        return result

    return {"before": window(previous_at - 600, previous_at), "after": window(current_at, current_at + 600)}


def route_comparison(connection, target, check_id):
    pair = connection.execute(f"""
        SELECT current.id, ({PREVIOUS_ROUTE}) AS previous
        FROM checks AS current
        WHERE current.target = ? AND current.id = ? AND current.route_id IS NOT NULL
    """, (target, check_id)).fetchone()
    if not pair or pair["previous"] is None:
        return None
    rows = connection.execute("""
        SELECT checks.id, at, route_id, status, address, destination, hops, timings
        FROM checks JOIN routes ON routes.id = checks.route_id
        WHERE checks.id IN (?, ?)
    """, (pair["id"], pair["previous"]))
    checks = {row["id"]: decode_check(row) for row in rows}
    current, previous = checks.get(pair["id"]), checks.get(pair["previous"])
    if not current or not previous:
        return None
    positions = changed_positions(previous["hops"], current["hops"])
    if not positions and not destination_changed(previous["destination"], current["destination"]):
        return None
    return {"current": current, "previous": previous, "positions": positions,
            "measurements": path_measurements(target, previous["at"], current["at"])}


def decode_check(row):
    return dict(row) | {"hops": json.loads(row["hops"] or "[]"), "timings": json.loads(row["timings"])}


def observed_hop_changes(known, replies, old_end, new_end):
    changes = []
    for position in sorted(known.keys() | replies.keys()):
        old, new = known.get(position), replies.get(position)
        replaced = old and new and old != new
        shortened = old and new_end and position > new_end
        extended = new and old_end and position > old_end
        if replaced or shortened or extended:
            changes.append([position, old, new])
    return changes


def route_periods(connection, target, newest_id):
    """Summarize consecutive observations, retaining known replies through intermittent silence."""
    routes = {row["id"]: (row["destination"], json.loads(row["hops"])) for row in connection.execute(
        "SELECT id, destination, hops FROM routes WHERE target = ?", (target,))}
    checks = connection.execute(
        "SELECT id, at, route_id, status FROM checks WHERE target = ? AND id <= ? ORDER BY id",
        (target, newest_id))
    periods = deque(maxlen=PERIOD_PAGE + 1)
    known = {}
    destination = end_hop = previous_hops = None
    previous_at = earliest = None
    for (route, status), batch in groupby(checks, lambda row: (row["route_id"], row["status"])):
        first = last = next(batch)
        count = 1
        for last in batch:
            count += 1
        if earliest is None:
            earliest = first["id"]
        address, hops = routes.get(route, (None, []))
        replies = {i: ip for i, ip in enumerate(hops, 1) if ip}
        end = hops.index(address) + 1 if status == "reached" and address and address in hops else None
        differences = observed_hop_changes(known, replies, end_hop, end)
        new_destination = bool(replies and destination_changed(destination, address))
        unseen = not replies
        if not periods or differences or new_destination or unseen != periods[-1]["unobserved"]:
            period = {"id": first["id"], "start": first["at"], "end": last["at"], "count": 0,
                      "unobserved": unseen, "partial": 0}
            if differences or new_destination:
                period["hops"] = differences
                if new_destination:
                    period["destination"] = [destination, address]
                # The comparison endpoint uses the preceding recorded trace. Offer it only
                # when that pair contains the same evidence as the accumulated observations.
                raw_changes = [[p, old, new] for p, (old, new) in
                               enumerate(zip_longest(previous_hops or [], hops), 1) if old != new]
                if previous_hops and raw_changes == differences:
                    period["compare_at"] = previous_at
                known, destination, end_hop = {}, None, None
            periods.append(period)
        period = periods[-1]
        period["count"] += count
        period["end"] = last["at"]
        if not unseen:
            if status != "reached" or any(ip is None for ip in hops):
                period["partial"] += count
            known.update(replies)
            destination = address or destination
            end_hop = end or end_hop
        previous_hops, previous_at = hops, last["at"]
    page = list(reversed(periods))[:PERIOD_PAGE]
    return {"periods": page, "next": page[-1]["id"] if len(periods) > PERIOD_PAGE else None,
            "earliest": earliest}


def history(connection, target, before, change=None, periods=False):
    limit = 1 if periods else HISTORY_PAGE
    rows = connection.execute(
        "SELECT checks.id, at, route_id, status, address, destination, hops, timings "
        "FROM checks LEFT JOIN routes ON routes.id = checks.route_id "
        "WHERE checks.target = ? AND checks.id < ? ORDER BY checks.id DESC LIMIT ?",
        (target, before, limit if periods else limit + 1),
    ).fetchall()
    checks = [decode_check(row) for row in rows[:limit]]
    comparison = route_comparison(connection, target, change) if change is not None else None
    active = active_settings()
    lookup_checks = checks + ([comparison["previous"], comparison["current"]] if comparison else [])
    enrichment_data = enrichment.lookup([hop for check in lookup_checks for hop in check["hops"]], active.get("asn"))
    return {
        "collector": COLLECTOR,
        "timezone": active.get("timezone"),
        "checks": checks,
        **({"comparison": comparison} if change is not None else {}),
        **enrichment_data,
        **(route_periods(connection, target, checks[0]["id"] if checks else 0) if periods else
           {"next": checks[-1]["id"] if len(rows) > limit else None}),
        "queued": connection.execute("SELECT 1 FROM requests WHERE target = ?", (target,)).fetchone() is not None,
    }


def respond(status, result):
    print(f"Status: {status}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n")
    print(json.dumps(result))


def enqueue_manual(connection, target):
    from settings import RequestError

    now = int(time.time())
    with connection:
        connection.execute("BEGIN IMMEDIATE")
        if connection.execute("SELECT 1 FROM requests WHERE target=?", (target,)).fetchone():
            return
        connection.execute("DELETE FROM manual_runs WHERE requested_at<=?", (now - 60,))
        if connection.execute("SELECT COUNT(*) FROM requests").fetchone()[0] >= MANUAL_QUEUE_LIMIT:
            raise RequestError("429 Too Many Requests", "The manual traceroute queue is full. Try again shortly.")
        if connection.execute("SELECT COUNT(*) FROM manual_runs").fetchone()[0] >= MANUAL_REQUESTS_PER_MINUTE:
            raise RequestError("429 Too Many Requests", "The manual traceroute limit was reached. Try again in a minute.")
        if connection.execute(
            "SELECT 1 FROM manual_runs WHERE target=? AND requested_at>?",
            (target, now - MANUAL_TARGET_COOLDOWN),
        ).fetchone():
            raise RequestError("429 Too Many Requests", "Wait 30 seconds between manual traces for this target.")
        connection.execute("INSERT INTO requests VALUES (?,?)", (target, now))
        connection.execute("INSERT INTO manual_runs VALUES (?,?)", (target, now))


def cgi_main():
    from auth import require_session, require_viewer, verify_origin
    from settings import RequestError as AccessError

    try:
        method = os.getenv("REQUEST_METHOD", "GET")
        if method == "POST":
            require_session()
            verify_origin()
            if os.getenv("HTTP_X_SMOKEPING_TRACE") != "request":
                raise AccessError("403 Forbidden", "Invalid traceroute request.")
        elif method == "GET":
            require_viewer()
        else:
            raise AccessError("405 Method Not Allowed", "Unsupported request.")
        args = parse_qs(os.getenv("QUERY_STRING", ""), max_num_fields=8)
        target = args.get("target", [""])[0]
        if not TARGET_ID.fullmatch(target) or target not in configured_targets():
            raise AccessError("404 Not Found", "Traceroute is unavailable for this target.")
        with closing(database()) as connection:
            if method == "POST":
                enqueue_manual(connection, target)
            before = min(int(args.get("before", [str(2**63 - 1)])[0]), 2**63 - 1)
            change = int(args["change"][0]) if method == "GET" and "change" in args else None
            if change is not None and not 0 < change < 2**63:
                raise ValueError("Invalid check id.")
            periods = args.get("view") == ["periods"]
            respond("202 Accepted" if method == "POST" else "200 OK", history(connection, target, before, change, periods))
    except AccessError as error:
        respond(error.status, {"error": str(error)})
    except ValueError:
        respond("400 Bad Request", {"error": "Invalid history request."})
    except sqlite3.Error as error:
        print(str(error), file=sys.stderr)
        respond("503 Service Unavailable", {"error": "Traceroute history is starting or temporarily unavailable."})


if __name__ == "__main__":
    schedule()
