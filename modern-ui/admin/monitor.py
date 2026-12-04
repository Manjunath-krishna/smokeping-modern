"""Read SmokePing's completed probe samples and derive collection freshness."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import ipaddress
import json
import math
import os
import re
import subprocess
import time
from pathlib import Path
from urllib.parse import parse_qs

import settings

INDEX = Path("/usr/share/webapps/smokeping/js/target-index.json")
SNAPSHOT = settings.RUNTIME / "monitor-snapshot.json"
TARGET_ID = re.compile(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*")
TREND_SECONDS = 3600
TREND_POINTS = 36


def target_index():
    try:
        items = json.loads(INDEX.read_text())
    except (OSError, ValueError):
        return {}
    return {item["id"]: item for item in items if TARGET_ID.fullmatch(item["id"])}


def number(text):
    try:
        value = float(text)
        return value if math.isfinite(value) else None
    except (ValueError, TypeError):
        return None


def archive(target):
    id = target.get("archive_id", target["id"])
    if not TARGET_ID.fullmatch(id):
        return None
    path = settings.DATA.joinpath(*id.split(".")).with_suffix(".rrd")
    return path if path.resolve().is_relative_to(settings.DATA.resolve()) else None


def rrdtool(command, path, *args):
    try:
        result = subprocess.run(
            ["/usr/bin/rrdtool", command, str(path), *map(str, args)],
            capture_output=True, text=True, timeout=5, env={**os.environ, "LC_ALL": "C"},
        )
        return result.stdout if result.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        return ""


def previous_measurement(path, fields, step, updated):
    # Search from the most precise AVERAGE archive to the coarsest one.
    archives = set()
    for key, value in fields.items():
        if key.endswith(".cf") and value == '"AVERAGE"':
            prefix = key.removesuffix(".cf")
            archives.add((int(fields[prefix + ".pdp_per_row"]) * step, int(fields[prefix + ".rows"])))
    for interval, rows in sorted(archives):
        end = updated // interval * interval
        start = max(315532800, end - rows * interval)
        if start >= end:
            continue
        lines = rrdtool("fetch", path, "AVERAGE", "--resolution", interval, "--start", start, "--end", end).splitlines()
        if not lines or "loss" not in lines[0].split():
            continue
        column = lines[0].split().index("loss")
        for line in reversed(lines[1:]):
            epoch, separator, values = line.partition(":")
            if separator and int(epoch) <= end and number(values.split()[column]) is not None:
                return int(epoch)
    return None


def read_sample(target, cache=None, include_trend=False):
    path = archive(target) if target.get("address") else None
    if path is None:
        return None
    try:
        metadata = path.stat()
    except OSError:
        if cache is not None:
            cache.pop(target["id"], None)
        return None
    marker = (metadata.st_ino, metadata.st_mtime_ns)
    id = target["id"]
    if cache is not None and id in cache and cache[id][0] == marker and cache[id][1] is not None:
        return cache[id][1]
    fields = dict(line.split(" = ", 1) for line in rrdtool("info", path).splitlines() if " = " in line)
    if "step" not in fields or "last_update" not in fields:
        if cache is not None:
            cache[id] = (marker, None)
        return None
    updated, step = int(fields["last_update"]), int(fields["step"])
    values = {key.removeprefix("ds[").removesuffix("].last_ds"): value.strip('"') for key, value in fields.items()
              if key.startswith("ds[") and key.endswith("].last_ds")}
    pings = sum(bool(re.fullmatch(r"ping\d+", key)) for key in values)
    loss, median = number(values.get("loss")), number(values.get("median"))
    previous = None if cache is None or id not in cache else cache[id][1]
    last = updated if loss is not None else (
        previous["last_measurement"] if previous and previous["last_measurement"] and cache[id][0][0] == marker[0]
        else previous_measurement(path, fields, step, updated)
    )
    sample = {
        "updated": updated, "step": step, "last_measurement": last,
        "loss": None if loss is None or not pings else min(100, max(0, 100 * loss / pings)),
        "latency": None if median is None else median * 1000,
    }
    if include_trend and last is not None:
        from measurements import summarize

        try:
            measurement = summarize(path, start=updated - TREND_SECONDS, end=updated,
                                    width=TREND_POINTS, include_series=True, series_limit=TREND_POINTS)
            sample["trend"] = measurement["series"] | {"end": updated}
        except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError):
            pass  # A trend failure does not invalidate the latest probe sample.
    if cache is not None:
        cache[id] = (marker, sample)
    return sample


def snapshot():
    try:
        return json.loads(SNAPSHOT.read_text())
    except (OSError, ValueError):
        return {}


def refresh_snapshot(cache):
    entries = {entry.get("archive_id", entry["id"]): entry for entry in target_index().values() if entry["address"]}
    for id in cache.keys() - entries.keys():
        del cache[id]
    previous = snapshot()
    data = {}
    for id, entry in entries.items():
        sample = read_sample(entry | {"id": id}, cache, include_trend=True)
        if sample is None and id in cache:
            sample = (previous.get(id) or {}) | {"archive_error": True}
        data[id] = sample
    if data != previous:
        settings.atomic_write(SNAPSHOT, settings.encode(data), 0o644)


def status(target, now, current):
    id = target.get("archive_id", target["id"])
    sample = current.get(id) or {}
    step = sample.get("step", target.get("step"))
    last = sample.get("last_measurement")
    loss = sample.get("loss")
    read_failed = sample.get("archive_error", False)
    if read_failed:
        state = "Archive unavailable"
    elif last is None:
        state = "Waiting for data"
    elif step and now - last >= step * 2:
        state = "Stale"
    elif loss is None:
        state = "Missing data"
    else:
        state = "Collecting"
    return {"state": state, "last_measurement": last, "step": step, "loss": loss,
            "latency": sample.get("latency")}


def alert_episodes(db, targets, now):
    # Delivery rows fan out to channels. Pair transitions before limiting the feed.
    rows = db.execute("""
        SELECT DISTINCT target, event, COALESCE(observed_at, created) AS at,
               json_extract(payload, '$.rule') AS rule, json_extract(payload, '$.metric') AS metric,
               json_extract(payload, '$.threshold') AS threshold, json_extract(payload, '$.value') AS value,
               json_extract(payload, '$.rule_id') AS rule_id,
               json_extract(payload, '$.incident_peak.start') AS peak_start,
               json_extract(payload, '$.incident_peak.peak') AS retained_peak
        FROM deliveries WHERE event IN ('alert','recovery')
        ORDER BY at, event
    """)
    episodes = []
    opened = {}
    for row in rows:
        target = row["target"]
        if target not in targets:
            continue
        legacy = (target, row["rule"], row["metric"], row["threshold"])
        key = (target, row["rule_id"]) if row["rule_id"] is not None else legacy
        if row["event"] == "alert":
            episode = {"target": target, "event": "alert", "at": row["at"], "start": row["at"],
                       "end": None, "rule": row["rule"], "metric": row["metric"],
                       "trigger": number(row["value"]), "rule_id": row["rule_id"]}
            episodes.append(episode)
            opened[key] = episode
        else:
            episode = opened.pop(key, None)
            if episode is None and key != legacy:
                episode = opened.pop(legacy, None)
            if episode is None:
                episode = {"target": target, "event": "alert", "start": None, "rule": row["rule"],
                           "metric": row["metric"], "trigger": None}
                episodes.append(episode)
            episode.update(at=row["at"], end=row["at"])
            if row["retained_peak"] is not None and row["peak_start"] == episode["start"]:
                episode["peak"] = row["retained_peak"]

    from measurements import summarize
    ordered = sorted(episodes, key=lambda item: -item["at"])
    recent = [item for item in ordered if item["end"] is None]
    recent.extend(item for item in ordered[:10] if item["end"] is not None)
    for item in recent:
        field = {"Packet loss": "peak_loss_percent", "Median latency": "peak_latency_ms"}.get(item["metric"])
        if not field or item["start"] is None:
            continue
        if item["end"] is None and item.get("rule_id") is not None:
            saved = db.execute("SELECT peak FROM incident_peak_state WHERE rule=? AND target=? AND start=?",
                               (item["rule_id"], item["target"], item["start"])).fetchone()
            if saved:
                item["peak"] = saved["peak"]
        if "peak" in item:
            continue
        path = archive(targets[item["target"]])
        if path is None or not path.is_file():
            continue
        try:
            summary = summarize(path, item["start"] - 1, item["end"] or now, width=600)
            observed = [v for v in (summary.get(field), item["trigger"]) if v is not None]
            if summary.get(field) is not None and observed:
                item["peak"] = max(observed)
        except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError):
            pass
    return recent


def group_archives(group, catalog, index):
    """Resolve group assignments and aggregate graph members to measured archives."""
    children = {}
    for entry in catalog["groups"]:
        children.setdefault(entry["parent"], []).append(entry["id"])
    groups = set()
    pending = [group]
    while pending:
        current = pending.pop()
        if current not in groups:
            groups.add(current)
            pending.extend(children.get(current, ()))

    archives = set()
    for host in catalog["hosts"]:
        if groups.isdisjoint(host["groups"]):
            continue
        archive_id = host.get("archive_id") or host["id"]
        archives.add(archive_id)
        graph = index.get(host["id"]) or index.get(archive_id, {})
        archives.update(member["archive"] for member in graph.get("members", ()))
    return archives


def overview(entries, now, include_incidents=True):
    import alerts
    from history import INCIDENT_WINDOW, database
    from route_history import recent_route_changes

    import enrichment

    current = snapshot()
    runtime = settings.runtime()
    asn = runtime.get("asn")
    exchange_cache = enrichment.load_json(enrichment.CACHE / "exchanges.json")
    networks = enrichment.exchange_index(exchange_cache.get("prefixes", []))
    local = exchange_cache if asn and asn == exchange_cache.get("local_asn") else {}
    hosts = []
    for entry in entries:
        exchange = None
        try:
            address = ipaddress.ip_address(entry["address"])
        except ValueError:
            pass  # A configured hostname alone does not identify an exchange.
        else:
            exchange = enrichment.exchange_for(address, networks) or local.get("local_interfaces", {}).get(str(address))
        hosts.append({"id": entry["id"], "label": entry["label"], "exchange": (exchange or {}).get("name"),
                      "group": entry.get("group"),
                      "trend": (current.get(entry.get("archive_id", entry["id"])) or {}).get("trend")}
                     | status(entry, now, current))
    result = {"hosts": hosts, "incidents": [], "trend_end": now, "trend_seconds": TREND_SECONDS,
              "network_name": runtime.get("network_name") or local.get("local_name"),
              "asn": asn, "probe_location": runtime.get("probe_location")}
    if not include_incidents or not hosts:
        return result

    targets = {entry["id"]: entry for entry in entries}
    with closing(alerts.connect()) as db:
        incidents = alert_episodes(db, targets, now)

    try:
        with closing(database()) as trace_db:
            changes = recent_route_changes(trace_db, now - 86400, now, targets=targets)
            for incident in incidents:
                at = incident["at"]
                near = recent_route_changes(trace_db, at - INCIDENT_WINDOW, at + INCIDENT_WINDOW, incident["target"])
                incident["change"] = min(near, key=lambda change: abs(change["at"] - at), default=None)
            routes = [change | {"event": "route"} for change in changes if change["target"] in targets][:10]
            incidents = sorted([*incidents, *routes], key=lambda incident: -incident["at"])
    except settings.sqlite3.Error:
        # Collection status and alert history remain useful while traces are starting.
        for incident in incidents:
            incident["trace_unavailable"] = True
    return result | {"incidents": [incident | {"window": INCIDENT_WINDOW} for incident in incidents]}


def loss_ranking(entries, now):
    from measurements import summarize

    start = now - 10800

    def read(entry):
        path = archive(entry)
        if path is None or not path.is_file():
            return None
        try:
            summary = summarize(path, start, now, width=600)
        except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError):
            return None
        if summary["loss_percent"] is None:
            return None
        return {"id": entry["id"], "label": entry["label"], "loss_percent": summary["loss_percent"],
                "samples": summary["samples"], "missing": summary["missing"]}

    with ThreadPoolExecutor(max_workers=4) as workers:
        rows = [row for row in workers.map(read, entries) if row is not None]
    rows.sort(key=lambda row: (-row["loss_percent"], row["label"].casefold(), row["id"]))
    return {"start": start, "end": now, "hosts": rows}


def storage_size(path):
    try:
        return path.stat().st_size if path is not None else 0
    except OSError:
        return 0


def diagnostics(entries, now):
    import alerts

    runtime = settings.runtime()
    archives = {archive(entry) for entry in entries if entry["address"]}
    try:
        trace = json.loads((settings.RUNTIME / "trace-metrics.json").read_text())
    except (OSError, ValueError):
        trace = None
    with closing(alerts.connect()) as db:
        count, oldest = db.execute("SELECT COUNT(*), MIN(created) FROM deliveries WHERE state='queued'").fetchone()
    trace_path = settings.DATA / "traceroute.sqlite3"
    return {
        "rrd_bytes": sum(map(storage_size, archives)),
        "trace_bytes": storage_size(trace_path) + storage_size(trace_path.with_name(trace_path.name + "-wal")),
        "trace": trace, "retention_days": runtime.get("retention", 30),
        "delivery_queue": count, "oldest_delivery_seconds": max(0, now - oldest) if oldest is not None else None,
    }


def cgi_main():
    query = parse_qs(os.getenv("QUERY_STRING", ""))
    index = target_index()
    now = int(time.time())
    zone = settings.runtime().get("timezone", "Etc/UTC")
    if query == {"diagnostics": ["1"]}:
        from auth import require_session

        try:
            require_session()
            settings.respond("200 OK", diagnostics(index.values(), now))
        except settings.RequestError as error:
            settings.respond(error.status, {"error": str(error)})
        except (OSError, settings.sqlite3.Error):
            settings.respond("503 Service Unavailable", {"error": "Worker status is temporarily unavailable."})
        return
    group = query.pop("group", [None])[0]
    if group and ("overview" not in query or not TARGET_ID.fullmatch(group)):
        settings.respond("400 Bad Request", {"error": "Invalid overview group."})
        return
    if query in ({"overview": ["1"]}, {"overview": ["targets"]}, {"ranking": ["loss"]}):
        entries = {entry.get("archive_id", entry["id"]): entry for entry in reversed(list(index.values())) if entry["address"]}
        try:
            if group:
                catalog = json.loads((settings.RUNTIME / "target-catalog.json").read_text())
                members = group_archives(group, catalog, index)
                entries = {key: entry for key, entry in entries.items() if key in members}
            payload = (overview(entries.values(), now, query["overview"] == ["1"])
                       if "overview" in query else loss_ranking(entries.values(), now))
            settings.respond("200 OK", payload | {"timezone": zone})
        except (OSError, settings.sqlite3.Error):
            settings.respond("503 Service Unavailable", {"error": "Monitoring results are temporarily unavailable."})
        return
    entry = index.get(query.get("target", [""])[0])
    if entry is None or not entry["address"]:
        settings.respond("404 Not Found", {"error": "Choose a monitored host."})
        return
    settings.respond("200 OK", status(entry, now, snapshot()) | {"timezone": zone})
