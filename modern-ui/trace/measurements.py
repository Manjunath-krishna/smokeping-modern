"""Summaries and bounded chart series from SmokePing's AVERAGE archives."""

import json
import math
import os
import re
import statistics
import subprocess
import time
from datetime import datetime
from urllib.parse import parse_qs
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from history import DATA, TARGET_ID, TARGET_INDEX, active_settings


DATE = re.compile(r"\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?")
RELATIVE = re.compile(r"now-(\d{1,9})([smhdw])")
MIN_EPOCH = 315532800
SERIES_LIMIT = 600
LATENCY_METRICS = {"median", "max", "stddev"}


def timezone():
    name = active_settings().get("timezone") or os.environ.get("TZ", "Etc/UTC")
    try:
        return ZoneInfo(name)
    except (ValueError, ZoneInfoNotFoundError):
        return ZoneInfo("Etc/UTC")


def timestamp(value, zone, now):
    value = value.strip()
    relative = RELATIVE.fullmatch(value)
    if value == "now":
        epoch = now
    elif relative:
        seconds = {"s": 1, "m": 60, "h": 3600, "d": 86400, "w": 604800}
        epoch = now - int(relative[1]) * seconds[relative[2]]
    elif re.fullmatch(r"[0-9]{1,10}", value):
        epoch = int(value)
    elif DATE.fullmatch(value):
        entered = datetime.fromisoformat(value)
        if entered.tzinfo is not None:
            epoch = int(entered.timestamp())
        else:
            candidates = set()
            for fold in (0, 1):
                candidate = entered.replace(tzinfo=zone, fold=fold).timestamp()
                if datetime.fromtimestamp(candidate, zone).replace(tzinfo=None) == entered:
                    candidates.add(int(candidate))
            if not candidates:
                raise ValueError("This local time does not exist. Enter a time outside the clock change.")
            if len(candidates) > 1:
                raise ValueError("This local time occurs twice. Include a UTC offset, such as -04:00.")
            epoch = candidates.pop()
    else:
        raise ValueError("Use YYYY-MM-DD HH:mm, a Unix timestamp in seconds, or now.")
    if not MIN_EPOCH <= epoch < 2**32:
        raise ValueError("Choose a time from 1980 through 2106.")
    return epoch


def rrdtool(*args):
    return subprocess.run(
        ["rrdtool", *map(str, args)], capture_output=True, text=True, check=True, timeout=5,
        env={**os.environ, "LC_ALL": "C"},
    ).stdout


def chart_points(rows, start, end, resolution, limit=SERIES_LIMIT):
    # Group archive intervals for wide ranges while retaining peak loss for shading.
    size = max(1, math.ceil((end // resolution - start // resolution) / limit))
    buckets = {}
    for boundary, latency, loss in rows:
        index = (boundary // resolution - start // resolution - 1) // size
        aggregate = buckets.setdefault(index, [0.0, 0, None])
        if latency is not None:
            aggregate[0] += latency
            aggregate[1] += 1
        if loss is not None:
            aggregate[2] = max(loss, aggregate[2]) if aggregate[2] is not None else loss
    points = [[index, round(total / count, 4) if count else None,
               round(loss, 4) if loss is not None else None]
              for index, (total, count, loss) in sorted(buckets.items()) if count or loss is not None]
    return {"step": size * resolution, "origin": start // resolution * resolution, "points": points}


def summarize(path, start, end, width, include_series=False, metric="median", series_limit=SERIES_LIMIT):
    info = dict(line.split(" = ", 1) for line in rrdtool("info", path).splitlines() if " = " in line)
    step = int(info["step"])
    last = int(info["last_update"])
    archives = []
    for key, value in info.items():
        if key.endswith(".cf") and value == '"AVERAGE"':
            prefix = key.removesuffix(".cf")
            resolution = step * int(info[prefix + ".pdp_per_row"])
            oldest = (last // resolution - int(info[prefix + ".rows"])) * resolution
            archives.append((oldest, resolution))
    if not archives:
        raise ValueError("This graph has no average measurements.")

    graph_resolution = max(step, (end - start) // width)
    covered = [archive for archive in archives if archive[0] <= start]
    oldest, resolution = min(covered or archives, key=lambda archive: (
        archive[0] if not covered else 0, abs(archive[1] - graph_resolution),
    ))
    first = max(start // resolution * resolution, oldest)
    last_complete = min(end // resolution * resolution, last // resolution * resolution)
    expected = end // resolution - start // resolution
    # Averages of individual ping slots cannot reconstruct a consolidated batch's
    # maximum or standard deviation. Only calculate those from native intervals.
    if resolution != step or expected > SERIES_LIMIT:
        metric = "median"
    if first >= last_complete:
        result = {"resolution": resolution, "missing": expected, "samples": expected,
                  "latency_ms": None, "loss_percent": None, "latency_metric": metric,
                  "latency_intervals": 0, "loss_intervals": 0}
        if include_series:
            result["series"] = chart_points([], start, end, resolution, series_limit)
        return result

    fetched = rrdtool("fetch", path, "AVERAGE", "--start", first, "--end", last_complete,
                      "--resolution", resolution).splitlines()
    columns = fetched[0].split()
    median_index, loss_index = columns.index("median"), columns.index("loss")
    ping_indices = [index for index, name in enumerate(columns) if re.fullmatch(r"ping\d+", name)]
    pings = len(ping_indices)
    if not pings:
        metric = "median"
    first_loss = first_clear = None
    latest_measurement = None
    latencies, losses, rows = [], [], []
    for line in fetched[1:]:
        boundary, separator, values = line.partition(":")
        if not separator or not start < int(boundary) <= min(end, last_complete):
            continue
        values = values.split()
        latency, loss = float(values[median_index]), float(values[loss_index])
        if metric != "median":
            timings = [float(values[index]) for index in ping_indices]
            timings = [timing for timing in timings if math.isfinite(timing)]
            if not timings:
                latency = math.nan
            elif metric == "max":
                latency = max(timings)
            else:
                latency = statistics.pstdev(timings)
        known_latency, known_loss = math.isfinite(latency), math.isfinite(loss) and bool(pings)
        if known_latency:
            latencies.append(latency)
        if known_loss:
            losses.append(loss)
            if first_loss is None and loss > 0:
                first_loss = int(boundary)
            elif first_loss is not None and first_clear is None and loss == 0:
                first_clear = int(boundary)
        if known_latency or known_loss:
            latest_measurement = int(boundary)
        if include_series and (known_latency or known_loss):
            rows.append((int(boundary), latency * 1000 if known_latency else None,
                         min(100, max(0, 100 * loss / pings)) if known_loss else None))

    result = {"first_loss": first_loss, "first_clear": first_clear,
              "resolution": resolution, "missing": max(0, expected - len(losses)), "samples": expected,
              "latency_metric": metric, "latency_intervals": len(latencies), "loss_intervals": len(losses),
              "peak_latency_ms": max(latencies) * 1000 if latencies else None,
              "peak_loss_percent": max(losses) / pings * 100 if losses else None,
              "latency_ms": statistics.mean(latencies) * 1000 if latencies else None,
              "loss_percent": statistics.mean(losses) / pings * 100 if losses else None}
    if include_series:
        result["latest_measurement"] = latest_measurement
        result["series"] = chart_points(rows, start, end, resolution, series_limit)
    return result


def archive_path(archive):
    base, separator, slave = archive.partition("~")
    if not TARGET_ID.fullmatch(base) or (separator and not re.fullmatch(r"[A-Za-z0-9_-]+", slave)):
        return None
    path = DATA / (base.replace(".", "/") + separator + slave + ".rrd")
    return path if path.resolve().is_relative_to(DATA.resolve()) and path.is_file() else None


def graph_measurements(target, selected, include_series, metric):
    base, separator, slave = target.partition("~")
    if not TARGET_ID.fullmatch(base) or (separator and not re.fullmatch(r"[A-Za-z0-9_-]+", slave)):
        return {"unavailable": True}
    catalog = json.loads(TARGET_INDEX.read_text())
    entry = next((item for item in catalog if item["id"] == base), None)
    if not entry:
        return {"unavailable": True}
    if "members" in entry and not separator:
        members = []
        for member in entry["members"]:
            summary = None
            try:
                path = archive_path(member["archive"])
                if path:
                    summary = summarize(path, **selected, width=600, include_series=include_series, metric=metric)
            except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError):
                # One missing or damaged archive must not hide the other member series.
                pass
            members.append({"id": member["id"], "label": member["label"], "measurement": summary})
        return {"members": members}
    if entry["address"]:
        path = archive_path(entry.get("archive_id", base) + separator + slave)
        if path:
            return summarize(path, **selected, width=600, include_series=include_series, metric=metric)
    return {"unavailable": True}


def route_events(target, start, end):
    from contextlib import closing
    import sqlite3
    from history import database
    from route_history import recent_route_changes

    try:
        with closing(database()) as db:
            changes = recent_route_changes(db, start, end, target=target)
    except (OSError, sqlite3.Error):
        return {"route_events": [], "route_history_unavailable": True}
    return {"route_events": [{"at": change["at"], "label": ", ".join(change["observations"])}
                             for change in reversed(changes[:8])]}


def cgi_main():
    params = parse_qs(os.environ.get("QUERY_STRING", ""), keep_blank_values=True)
    zone = timezone()
    status = "200 OK"
    response = {"timezone": zone.key}
    try:
        if params:
            now = int(time.time())
            selected = {}
            for field in ("start", "end"):
                try:
                    selected[field] = timestamp(params.get(field, [""])[0], zone, now)
                except ValueError as error:
                    response["field"] = field
                    raise error
            if selected["start"] >= selected["end"]:
                response["field"] = "end"
                raise ValueError("End time must be later than start time.")
            response.update(selected, as_of=now)
            if "validate" not in params:
                metric = params.get("metric", ["median"])[0]
                if metric not in LATENCY_METRICS:
                    raise ValueError("Choose a supported latency metric.")
                target = params.get("target", [""])[0]
                response.update(graph_measurements(target, selected, params.get("series") == ["1"], metric))
                if params.get("events") == ["1"] and "resolution" in response:
                    response.update(route_events(target, **selected))
    except ValueError as error:
        status = "400 Bad Request"
        response["error"] = str(error)
    except (OSError, subprocess.SubprocessError, KeyError):
        status = "503 Service Unavailable"
        response["error"] = "The measurement summary is temporarily unavailable."
    print(f"Status: {status}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\n\r\n"
          + json.dumps(response))
