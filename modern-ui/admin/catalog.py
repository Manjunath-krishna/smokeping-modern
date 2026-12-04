"""Overlay dashboard groups and host memberships on the native SmokePing inventory."""

import json
import re
import uuid

GROUP_ID = re.compile(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*")


def schema(connection):
    connection.executescript("""
        CREATE TABLE IF NOT EXISTS admin_groups (
            id TEXT PRIMARY KEY, name TEXT, parent TEXT, deleted INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS host_groups (
            host TEXT PRIMARY KEY, groups_json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_host_groups (
            host TEXT PRIMARY KEY, groups_json TEXT, remove_host INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS retired_hosts (id TEXT PRIMARY KEY);
    """)


def group_rows(connection, inventory):
    groups = {
        entry["id"]: dict(entry, native=True)
        for entry in inventory if entry["kind"] == "group"
    }
    overrides = connection.execute("SELECT id, name, parent, deleted FROM admin_groups").fetchall()
    removed = set()
    for id, name, parent, deleted in overrides:
        if deleted:
            removed.add(id)
        else:
            group = groups.setdefault(id, {"id": id, "kind": "group"})
            group.update(name=name, parent=parent)
    for id in removed:
        groups.pop(id, None)
    for group in groups.values():
        if group["parent"] not in groups:
            group["parent"] = ""
    return groups


def name_value(value):
    if not isinstance(value, str) or not re.fullmatch(r"[\w][\w .()&,'-]{0,79}", value.strip(), re.UNICODE):
        raise ValueError("Enter a display name of up to 80 characters.")
    return value.strip()


def group_id(value):
    if not isinstance(value, str) or not GROUP_ID.fullmatch(value):
        raise ValueError("Choose an existing host or group.")
    return value


def selected_groups(value, groups):
    if not isinstance(value, list) or len(value) > 100 or any(
        not isinstance(id, str) or id not in groups for id in value
    ):
        raise ValueError("Choose existing groups.")
    return list(dict.fromkeys(value))


def references(connection, inventory, include_pending=False):
    groups = group_rows(connection, inventory)
    current = dict(connection.execute("SELECT host, groups_json FROM host_groups"))
    if include_pending:
        current.update(connection.execute(
            "SELECT host, groups_json FROM pending_host_groups WHERE remove_host = 0"
        ))
    for entry in inventory:
        if entry["kind"] != "host":
            continue
        group_ids = json.loads(current[entry["id"]]) if entry["id"] in current else [entry["parent"]]
        entry["groups"] = [id for id in group_ids if id in groups]
    return list(groups.values())


def change_group(connection, data, inventory):
    groups = group_rows(connection, inventory)
    action = data.get("action")
    if action not in ("create", "edit", "delete"):
        raise ValueError("Choose a group action.")
    id = "group-" + uuid.uuid4().hex if action == "create" else group_id(data.get("id"))
    if action != "create" and id not in groups:
        raise ValueError("That group no longer exists.")
    if action == "delete":
        parent = groups[id]["parent"]
        for child in groups.values():
            if child["parent"] == id:
                save_group(connection, child["id"], child["name"], parent)
        connection.execute("""
            INSERT INTO admin_groups (id, deleted) VALUES (?, 1)
            ON CONFLICT(id) DO UPDATE SET deleted = 1
        """, (id,))
        return "Group deleted. Its hosts remain available."

    name = name_value(data.get("name"))
    parent = data.get("parent", "")
    if not isinstance(parent, str) or (parent and parent not in groups):
        raise ValueError("Choose an existing parent group.")
    ancestor = parent
    while ancestor:
        if ancestor == id:
            raise ValueError("A group cannot contain itself.")
        ancestor = groups[ancestor]["parent"]
    save_group(connection, id, name, parent)
    return "Group saved."


def save_group(connection, id, name, parent):
    connection.execute("""
        INSERT INTO admin_groups (id, name, parent) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent = excluded.parent, deleted = 0
    """, (id, name, parent))


def change_reference(connection, data, inventory):
    groups = group_rows(connection, inventory)
    host = group_id(data.get("host"))
    if not any(item["id"] == host and item["kind"] == "host" for item in inventory):
        raise ValueError("Choose an active host.")
    if connection.execute("SELECT 1 FROM pending_host_groups WHERE host = ?", (host,)).fetchone():
        raise ValueError("Apply or discard the pending host changes first.")
    if data.get("action") == "link":
        references(connection, inventory)
        current = next(item["groups"] for item in inventory if item["id"] == host)
        selected = selected_groups([data.get("group")], groups)
        assignments = list(dict.fromkeys(current + selected))
    elif data.get("action") == "unlink":
        references(connection, inventory)
        current = next(item["groups"] for item in inventory if item["id"] == host)
        assignments = [id for id in current if id != data.get("group")]
    else:
        raise ValueError("Choose a target action.")
    store_memberships(connection, host, assignments)
    return "Target links updated."


def store_memberships(connection, host, assignments):
    connection.execute("""
        INSERT INTO host_groups (host, groups_json) VALUES (?, ?)
        ON CONFLICT(host) DO UPDATE SET groups_json = excluded.groups_json
    """, (host, json.dumps(assignments)))


def stage_host(connection, host, item):
    connection.execute("""
        INSERT INTO pending_host_groups (host, groups_json, remove_host) VALUES (?, ?, ?)
        ON CONFLICT(host) DO UPDATE SET groups_json = excluded.groups_json, remove_host = excluded.remove_host
    """, (host, json.dumps(item["groups"]) if "groups" in item else None, int(item["action"] == "delete")))


def activate_hosts(connection):
    for host, groups, remove in connection.execute("SELECT host, groups_json, remove_host FROM pending_host_groups"):
        if remove:
            connection.execute("DELETE FROM host_groups WHERE host = ?", (host,))
            connection.execute("INSERT OR IGNORE INTO retired_hosts (id) VALUES (?)", (host,))
        elif groups is not None:
            store_memberships(connection, host, json.loads(groups))
    connection.execute("DELETE FROM pending_host_groups")
