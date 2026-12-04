"""Read stored route observations and compare the evidence across consecutive checks."""

import json
import subprocess
import time
from collections import deque
from itertools import groupby, zip_longest

PERIOD_PAGE = 20
OVERVIEW_CHECK_LIMIT = 2000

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
        if not replies:
            # A period with no observations cannot establish when a later change occurred.
            known, destination, end_hop = {}, None, None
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
