import fcntl
import http.client
import ipaddress
import json
import math
import os
import re
import smtplib
import socket
import sqlite3
import ssl
import sys
import time
from contextlib import closing
from email.message import EmailMessage
from string import Template
from threading import Thread
from urllib.parse import parse_qs, urlsplit

import monitor
import settings
from auth import require_session

TYPES = {"email": "Email", "telegram": "Telegram", "teams": "Microsoft Teams", "webhook": "Webhook"}
METRICS = {"loss": ("Packet loss", "%"), "latency": ("Median latency", " ms"),
           "missing": ("Missing data", " intervals")}
SECRET_FIELDS = {"endpoint", "bot_token", "password", "bearer"}
DEFAULT_SUBJECT = "SmokePing: ${status} · ${target}"
DEFAULT_BODY = "${rule}: ${target} (${address})\n${metric}: ${value}${unit} · threshold: ${threshold}${unit}"
TEMPLATES = {
    "email": {"subject": DEFAULT_SUBJECT, "body": DEFAULT_BODY + "\nRule status: ${status}"},
    "telegram": {"subject": "${status} · ${target}", "body": "${metric}: ${value}${unit} (limit ${threshold}${unit})\n${rule} · ${address}"},
    "teams": {"subject": "SmokePing · ${status}", "body": "${target} (${address})\n\n${metric}: ${value}${unit} · Threshold: ${threshold}${unit}\n\nRule: ${rule}"},
    "webhook": {"subject": "${status}: ${rule}", "body": "${target} (${address}): ${metric} ${value}${unit}; threshold ${threshold}${unit}"},
}
SAMPLE = {"status": "Test", "target": "Example target", "address": "192.0.2.10", "rule": "Example rule",
          "metric": "Packet loss", "value": "15", "unit": "%", "threshold": "10"}
SCHEMA = """
CREATE TABLE IF NOT EXISTS channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL,
    config TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, enabled INTEGER NOT NULL,
    test_after INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, target TEXT NOT NULL,
    metric TEXT NOT NULL, threshold REAL NOT NULL, consecutive INTEGER NOT NULL, channels TEXT NOT NULL,
    enabled INTEGER NOT NULL, created INTEGER NOT NULL, transport_mode TEXT NOT NULL DEFAULT 'custom'
);
CREATE TABLE IF NOT EXISTS alert_preferences (
    id INTEGER PRIMARY KEY CHECK (id=1), channels TEXT NOT NULL
);
INSERT OR IGNORE INTO alert_preferences (id, channels) VALUES (1, '[]');
CREATE TABLE IF NOT EXISTS evaluations (
    rule INTEGER NOT NULL REFERENCES rules(id) ON DELETE CASCADE,
    target TEXT NOT NULL, last_sample INTEGER NOT NULL, streak INTEGER NOT NULL,
    firing INTEGER NOT NULL, PRIMARY KEY (rule, target)
);
CREATE TABLE IF NOT EXISTS incident_peak_state (
    rule INTEGER NOT NULL REFERENCES rules(id) ON DELETE CASCADE, target TEXT NOT NULL,
    start INTEGER NOT NULL, peak REAL NOT NULL, PRIMARY KEY (rule, target)
);
CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT, channel INTEGER NOT NULL, channel_name TEXT NOT NULL,
    event TEXT NOT NULL, target TEXT NOT NULL, payload TEXT NOT NULL,
    created INTEGER NOT NULL, next_try INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'queued', error TEXT, observed_at INTEGER
);
CREATE INDEX IF NOT EXISTS deliveries_state ON deliveries(state, next_try);
CREATE INDEX IF NOT EXISTS deliveries_channel_event ON deliveries(channel, event, id);
"""


def connect():
    connection = sqlite3.connect(settings.STATE / "alerts.sqlite3", timeout=5)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def initialize():
    with closing(connect()) as connection:
        connection.execute("PRAGMA journal_mode = WAL")
        connection.executescript(SCHEMA)
        if not any(row["name"] == "transport_mode" for row in connection.execute("PRAGMA table_info(rules)")):
            with connection:
                connection.execute("ALTER TABLE rules ADD COLUMN transport_mode TEXT NOT NULL DEFAULT 'custom'")
        if not any(row["name"] == "observed_at" for row in connection.execute("PRAGMA table_info(deliveries)")):
            with connection:
                connection.execute("ALTER TABLE deliveries ADD COLUMN observed_at INTEGER")
        if not any(row["name"] == "test_after" for row in connection.execute("PRAGMA table_info(channels)")):
            with connection:
                connection.execute("ALTER TABLE channels ADD COLUMN test_after INTEGER NOT NULL DEFAULT 0")


def string(data, key, limit, required=True):
    value = data.get(key, "")
    if not isinstance(value, str) or len(value) > limit or "\0" in value or (required and not value.strip()):
        raise ValueError(f"Enter a valid {key.replace('_', ' ')}.")
    return value.strip()


def safe_address(value):
    return bool(re.fullmatch(r"[^\s<>,;@]+@[^\s<>,;@]+", value))


def endpoint_url(value, kind):
    try:
        url = urlsplit(value)
        local_http = kind == "webhook" and url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1", "::1")
        if (url.scheme != "https" and not local_http) or not url.hostname or url.username or url.password or url.fragment:
            raise ValueError
        if url.port is not None and not 1 <= url.port <= 65535:
            raise ValueError
        if any(character.isspace() for character in value):
            raise ValueError
    except ValueError as error:
        raise ValueError("Enter a valid HTTPS endpoint URL. Loopback HTTP is supported for webhook testing.") from error
    return value


def render(subject, body, fields):
    try:
        result = Template(subject).substitute(fields), Template(body).substitute(fields)
    except (KeyError, ValueError) as error:
        raise ValueError("Use the listed template variables. Write $$ for a literal dollar sign.") from error
    return (" ".join(result[0].splitlines()), result[1])


def find(connection, table, id):
    if type(id) is not int or id <= 0:
        raise ValueError("Choose an existing entry.")
    row = connection.execute(f"SELECT * FROM {table} WHERE id = ?", (id,)).fetchone()
    if row is None:
        raise ValueError("That entry no longer exists.")
    return row


def channel_config(data, kind, previous):
    def secret(key, required=False):
        value = string(data, key, 4096, required=False) or previous.get(key, "")
        if required and not value:
            raise ValueError(f"Enter a {key.replace('_', ' ')}.")
        return value

    if kind == "email":
        server = string(data, "server", 253)
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]*", server):
            raise ValueError("Enter an SMTP hostname.")
        security = data.get("security")
        if security not in ("starttls", "tls", "local") or (security == "local" and server not in ("127.0.0.1", "localhost")):
            raise ValueError("Choose STARTTLS or TLS for a remote SMTP server.")
        port = settings.number(data, "port", 1, 65535)
        sender = string(data, "sender", 254)
        recipients = [value.strip() for value in string(data, "recipients", 1200).split(",")]
        if not safe_address(sender) or not all(safe_address(value) for value in recipients) or len(recipients) > 10:
            raise ValueError("Enter a sender and up to ten comma-separated recipient email addresses.")
        username = string(data, "username", 254, required=False)
        return {"server": server, "port": port, "security": security, "sender": sender, "recipients": recipients,
                "username": username, "password": secret("password", bool(username)) if username else ""}
    if kind == "telegram":
        token = secret("bot_token", True)
        chat = string(data, "chat_id", 80)
        if not re.fullmatch(r"\d+:[A-Za-z0-9_-]{10,}", token) or not re.fullmatch(r"(?:-?\d+|@[A-Za-z0-9_]+)", chat):
            raise ValueError("Enter a Telegram bot token and chat ID or channel username.")
        thread = data.get("thread_id")
        if thread is not None and (type(thread) is not int or not 1 <= thread <= 2**31 - 1):
            raise ValueError("Enter a positive Telegram topic ID.")
        return {"bot_token": token, "chat_id": chat, "thread_id": thread}
    config = {"endpoint": endpoint_url(secret("endpoint", True), kind)}
    bearer = "" if data.get("clear_bearer") is True else secret("bearer")
    if bearer and not re.fullmatch(r"[!-~]+", bearer):
        raise ValueError("Enter a bearer token without spaces.")
    config["bearer"] = bearer
    return config


def save_channel(connection, data):
    id = data.get("id")
    prior = find(connection, "channels", id) if id is not None else None
    kind = data.get("kind")
    if not isinstance(kind, str) or kind not in TYPES or (prior and prior["kind"] != kind):
        raise ValueError("Choose a notification channel type. Create a new channel to switch types.")
    name = string(data, "name", 80)
    templates = TEMPLATES[kind]
    subject = string(data, "subject", 250, required=False) or templates["subject"]
    body = string(data, "body", 3000, required=False) or templates["body"]
    render(subject, body, SAMPLE)
    config = channel_config(data, kind, json.loads(prior["config"]) if prior else {})
    enabled = int(data.get("enabled") is True)
    values = (name, kind, settings.encode(config), subject, body, enabled)
    if prior:
        connection.execute("UPDATE channels SET name=?,kind=?,config=?,subject=?,body=?,enabled=? WHERE id=?", (*values, id))
        if config != json.loads(prior["config"]) or subject != prior["subject"] or body != prior["body"]:
            connection.execute("""
                UPDATE channels SET test_after = MAX(test_after, COALESCE(
                    (SELECT MAX(deliveries.id) FROM deliveries WHERE channel = channels.id AND event = 'test'), 0)
                ) WHERE id = ?
            """, (id,))
        return id
    return connection.execute("INSERT INTO channels (name,kind,config,subject,body,enabled) VALUES (?,?,?,?,?,?)", values).lastrowid


def default_channels(connection):
    return json.loads(connection.execute("SELECT channels FROM alert_preferences WHERE id=1").fetchone()["channels"])


def selected_channels(connection, channels, minimum=1):
    if not isinstance(channels, list) or not minimum <= len(channels) <= 20:
        raise ValueError("Select at least one notification channel." if minimum else "Choose up to 20 channels.")
    for channel in channels:
        find(connection, "channels", channel)
    return list(dict.fromkeys(channels))


def save_defaults(connection, data):
    channels = selected_channels(connection, data.get("channels"), minimum=0)
    if not channels and connection.execute("SELECT 1 FROM rules WHERE transport_mode='default'").fetchone():
        raise ValueError("Keep a default channel or change the rules that inherit it first.")
    connection.execute("UPDATE alert_preferences SET channels=? WHERE id=1", (settings.encode(channels),))


def save_rule(connection, data):
    id = data.get("id")
    prior = find(connection, "rules", id) if id is not None else None
    name = string(data, "name", 80)
    metric = data.get("metric")
    target = string(data, "target", 250, required=False)
    index = monitor.target_index()
    if target and target not in index:
        raise ValueError("Choose an active target.")
    mode = data.get("transport_mode", "custom")
    if not isinstance(metric, str) or metric not in METRICS or mode not in ("default", "custom", "mute"):
        raise ValueError("Choose an alert type and transport option.")
    if mode == "mute":
        if not target:
            raise ValueError("Choose a host to mute this alert type.")
        threshold, count, channels = 1, 1, []
    else:
        threshold = data.get("threshold")
        if metric == "missing":
            threshold = settings.number(data, "threshold", 2, 20)
            count = 1
        else:
            if type(threshold) not in (int, float) or not math.isfinite(threshold) or not 0 < threshold <= (100 if metric == "loss" else 120000):
                raise ValueError("Enter a positive threshold within the metric's range.")
            count = settings.number(data, "consecutive", 1, 20)
        channels = selected_channels(connection, data.get("channels")) if mode == "custom" else []
        if mode == "default" and not default_channels(connection):
            raise ValueError("Choose default transports before saving a rule that uses them.")
    enabled = int(data.get("enabled") is True)
    values = (name, target, metric, threshold, count, settings.encode(channels), enabled, mode)
    now = int(time.time())
    if prior:
        changed = any(prior[field] != value for field, value in zip(
            ("target", "metric", "threshold", "consecutive", "enabled", "transport_mode"),
            (target, metric, threshold, count, enabled, mode),
        ))
        connection.execute("UPDATE rules SET name=?,target=?,metric=?,threshold=?,consecutive=?,channels=?,enabled=?,transport_mode=?,created=? WHERE id=?",
                           (*values, now if changed else prior["created"], id))
        if changed:
            connection.execute("DELETE FROM evaluations WHERE rule=?", (id,))
    else:
        connection.execute("INSERT INTO rules (name,target,metric,threshold,consecutive,channels,enabled,transport_mode,created) VALUES (?,?,?,?,?,?,?,?,?)",
                           (*values, now))


def queue(connection, channel, fields, event, now, target_id=None, observed_at=None):
    if connection.execute("SELECT 1 FROM deliveries WHERE state='queued' LIMIT 1 OFFSET 4999").fetchone():
        if event == "test":
            raise ValueError("The alert delivery queue is full. Wait for pending deliveries and try again.")
        print("Alert delivery queue is full. Dropped an automatic notification.", file=sys.stderr)
        return
    subject, body = render(channel["subject"], channel["body"], fields)
    payload = fields | {"subject": subject, "message": body, "event": event}
    connection.execute("""
        INSERT INTO deliveries (channel,channel_name,event,target,payload,created,next_try,observed_at)
        VALUES (?,?,?,?,?,?,?,?)
    """, (channel["id"], channel["name"], event, target_id or fields["target"],
          settings.encode(payload), now, now, observed_at))


def mutate(connection, data):
    if not isinstance(data, dict):
        raise ValueError("Expected alert settings.")
    action = data.get("action")
    if action == "save-channel":
        return {"message": "Channel saved.", "channel_id": save_channel(connection, data)}
    if action == "save-defaults":
        save_defaults(connection, data)
        return {"message": "Default transports saved."}
    if action == "save-rule":
        save_rule(connection, data)
        return {"message": "Rule saved."}
    if action == "delete-rule":
        entry = find(connection, "rules", data.get("id"))
        connection.execute("DELETE FROM rules WHERE id=?", (entry["id"],))
        return {"message": "Rule deleted."}
    if action in ("delete-channel", "test-channel"):
        channel = find(connection, "channels", data.get("id"))
        if action == "test-channel":
            now = int(time.time())
            if connection.execute(
                "SELECT 1 FROM deliveries WHERE channel=? AND event='test' AND created>=?", (channel["id"], now - 5),
            ).fetchone():
                raise ValueError("A test was just queued for this channel.")
            queue(connection, channel, SAMPLE, "test", now)
            return {"message": "Test queued."}
        if channel["id"] in default_channels(connection):
            raise ValueError("Remove this channel from the default transports before deleting it.")
        if any(channel["id"] in json.loads(row["channels"]) for row in connection.execute("SELECT channels FROM rules")):
            raise ValueError("Remove this channel from its alert rules before deleting it.")
        connection.execute("DELETE FROM channels WHERE id=?", (channel["id"],))
        return {"message": "Channel deleted."}
    raise ValueError("Choose an alert action.")


def public_channel(connection, row):
    config = json.loads(row["config"])
    test = connection.execute("""
        SELECT id, state, error FROM deliveries WHERE channel=? AND event='test' AND id>?
        ORDER BY id DESC LIMIT 1
    """, (row["id"], row["test_after"])).fetchone()
    channel = {key: row[key] for key in ("id", "name", "kind", "subject", "body", "enabled")}
    return channel | {
        "last_test": dict(test) if test else None,
        "config": {key: value for key, value in config.items() if key not in SECRET_FIELDS},
        "saved": [key for key in SECRET_FIELDS if config.get(key)],
    }


def rule_channels(connection, rule):
    ids = default_channels(connection) if rule["transport_mode"] == "default" else json.loads(rule["channels"])
    return [channel for id in ids if (channel := connection.execute(
        "SELECT * FROM channels WHERE id=? AND enabled=1", (id,),
    ).fetchone()) is not None]


def policy_rules(host, metric, rules):
    scoped = [rule for rule in rules if rule["target"] == host and rule["metric"] == metric]
    selected = scoped or [rule for rule in rules if not rule["target"] and rule["metric"] == metric]
    active = [rule for rule in selected if rule["transport_mode"] != "mute"]
    if not selected:
        return "unconfigured", active
    if not active:
        return "muted", active
    return "override" if scoped else "inherited", active


def effective_policy(connection, host):
    rules = connection.execute("SELECT * FROM rules WHERE enabled=1 AND target IN ('',?) ORDER BY name,id", (host,)).fetchall()
    result = {}
    for metric in METRICS:
        status, active = policy_rules(host, metric, rules)
        result[metric] = {
            "state": status,
            "rules": [{"id": rule["id"], "name": rule["name"], "channels": [
                {"id": channel["id"], "name": channel["name"]} for channel in rule_channels(connection, rule)
            ]} for rule in active],
        }
    return result


def view(connection, host=""):
    return {
        "channels": [public_channel(connection, row) for row in connection.execute("SELECT * FROM channels ORDER BY name,id")],
        "rules": [dict(row) | {"channels": json.loads(row["channels"]), "firing": row["firing"] or 0}
                  for row in connection.execute("SELECT rules.*, SUM(evaluations.firing) AS firing "
                                                "FROM rules LEFT JOIN evaluations ON rules.id=evaluations.rule "
                                                "GROUP BY rules.id ORDER BY rules.name")],
        "deliveries": [dict(row) for row in connection.execute(
            "SELECT id, channel_name, event, target, created, observed_at, attempts, state, error FROM deliveries ORDER BY id DESC LIMIT 50"
        )],
        "targets": [{key: target[key] for key in ("id", "label", "address", "group")} for target in monitor.target_index().values()],
        "default_channels": default_channels(connection),
        "policy": effective_policy(connection, host) if host and host in monitor.target_index() else None,
        "defaults": {"templates": TEMPLATES, "sample": SAMPLE},
    }


def cgi_main():
    try:
        method = os.getenv("REQUEST_METHOD", "GET")
        if method not in ("GET", "POST"):
            settings.respond("405 Method Not Allowed", {"error": "Unsupported request."})
            return
        if method == "GET":
            require_session()
            with closing(connect()) as connection:
                host = parse_qs(os.getenv("QUERY_STRING", "")).get("host", [""])[0]
                settings.respond("200 OK", view(connection, host))
        else:
            data = settings.authorized_request()
            with closing(connect()) as connection, connection:
                connection.execute("BEGIN IMMEDIATE")
                result = mutate(connection, data)
            settings.respond("200 OK", result)
    except settings.RequestError as error:
        settings.respond(error.status, {"error": str(error)})
    except (ValueError, OverflowError) as error:
        settings.respond("400 Bad Request", {"error": str(error)})
    except (OSError, sqlite3.Error):
        settings.respond("503 Service Unavailable", {"error": "Alert settings are temporarily unavailable."})


def evaluate(connection, rule, target, measurement, now):
    timestamp, step = measurement["updated"], measurement["step"]
    id = target["id"]
    state = connection.execute(
        "SELECT last_sample,streak,firing FROM evaluations WHERE rule=? AND target=?", (rule["id"], id)
    ).fetchone()
    firing = bool(state and state["firing"])
    metric = rule["metric"]
    event = None
    if metric == "missing":
        timestamp = measurement["last_measurement"]
        if timestamp is None:
            return
        value = max(0, (now - (timestamp if firing else max(timestamp, rule["created"]))) // step)
        streak = 0
        if not firing and value >= rule["threshold"]:
            event, firing = "alert", True
        elif firing and timestamp > state["last_sample"] and value < rule["threshold"]:
            event, firing = "recovery", False
        else:
            return
    else:
        if timestamp < rule["created"] or now - timestamp > max(60, step * 2):
            return
        if state and timestamp <= state["last_sample"]:
            return
        streak = state["streak"] if state and timestamp - state["last_sample"] <= step * 1.5 else 0
        value = measurement[metric]
        if value is None:
            streak = 0
        elif value >= rule["threshold"]:
            streak = min(rule["consecutive"], streak + 1)
            if not firing and streak == rule["consecutive"]:
                event, firing = "alert", True
        else:
            streak = 0
            if firing:
                event, firing = "recovery", False
    connection.execute("""
        INSERT INTO evaluations (rule,target,last_sample,streak,firing) VALUES (?,?,?,?,?)
        ON CONFLICT(rule,target) DO UPDATE SET last_sample=excluded.last_sample,streak=excluded.streak,firing=excluded.firing
    """, (rule["id"], id, timestamp, streak, int(firing)))
    peak = None
    if metric in ("latency", "loss"):
        if event == "alert":
            connection.execute("INSERT OR REPLACE INTO incident_peak_state VALUES (?,?,?,?)",
                               (rule["id"], id, timestamp, value))
        elif firing and value is not None:
            connection.execute("UPDATE incident_peak_state SET peak=? WHERE rule=? AND target=? AND peak<?",
                               (value, rule["id"], id, value))
        elif event == "recovery":
            retained = connection.execute("SELECT start, peak FROM incident_peak_state WHERE rule=? AND target=?",
                                          (rule["id"], id)).fetchone()
            if retained:
                peak = dict(retained)
            connection.execute("DELETE FROM incident_peak_state WHERE rule=? AND target=?", (rule["id"], id))
    if event:
        label, unit = METRICS[metric]
        status = ("Missing data" if firing else "Collection resumed") if metric == "missing" else ("Alert" if firing else "Recovered")
        fields = {"status": status, "target": target["label"], "address": target["address"],
                  "rule_id": rule["id"], "rule": rule["name"], "metric": label, "value": f"{value:.4g}",
                  "unit": unit, "threshold": f"{rule['threshold']:g}"}
        if peak is not None:
            fields["incident_peak"] = peak
        observed_at = now if metric == "missing" and event == "alert" else timestamp
        for channel in rule_channels(connection, rule):
            queue(connection, channel, fields, event, now, id, observed_at)


def evaluate_targets(cache=None):
    if not (settings.RUNTIME / "collector-ready").exists():
        return
    with closing(connect()) as connection:
        rules = connection.execute("SELECT * FROM rules WHERE enabled=1").fetchall()
    if not rules:
        return
    index = monitor.target_index()
    required = index.keys() if any(not rule["target"] for rule in rules) else {rule["target"] for rule in rules} & index.keys()
    now = int(time.time())
    if cache is not None:
        for id in cache.keys() - required:
            del cache[id]
    samples = {id: monitor.read_sample(index[id], cache) for id in required}
    with closing(connect()) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        active = connection.execute("SELECT * FROM rules WHERE enabled=1").fetchall()
        for id, measurement in samples.items():
            for metric in METRICS:
                mode, selected = policy_rules(id, metric, active)
                if mode in ("override", "muted"):
                    connection.execute("""
                        DELETE FROM evaluations WHERE target=? AND rule IN
                        (SELECT id FROM rules WHERE target='' AND metric=?)
                    """, (id, metric))
                if measurement:
                    for rule in selected:
                        evaluate(connection, rule, index[id], measurement, now)


class DeliveryError(Exception):
    def __init__(self, message, retry=False):
        super().__init__(message)
        self.retry = retry


def permitted_destination(address):
    ip = ipaddress.ip_address(address)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    if ip.is_unspecified or ip.is_multicast:
        return False
    if os.getenv("SMOKEPING_ALLOW_PRIVATE_NOTIFICATIONS") == "1":
        return True
    return ip.is_global and not (ip.is_reserved or ip.is_loopback or ip.is_link_local)


def notification_connection(address, timeout, source_address=None):
    host, port = address
    candidates = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    allowed = [item for item in candidates if permitted_destination(item[4][0])]
    if not allowed:
        raise DeliveryError("Notification destination is blocked by the installation’s network policy.")
    deadline = time.monotonic() + timeout
    last_error = None
    for family, kind, protocol, _, endpoint in allowed:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        connection = socket.socket(family, kind, protocol)
        try:
            connection.settimeout(remaining)
            if source_address:
                connection.bind(source_address)
            # Connect to the address already checked by the policy. TLS still verifies the original hostname.
            connection.connect(endpoint)
            return connection
        except OSError as error:
            connection.close()
            last_error = error
    if last_error:
        raise last_error
    raise TimeoutError("No notification destination responded.")


class NotificationSMTP(smtplib.SMTP):
    def _get_socket(self, host, port, timeout):
        return notification_connection((host, port), timeout, self.source_address)


class NotificationSMTPTLS(smtplib.SMTP_SSL):
    def _get_socket(self, host, port, timeout):
        connection = notification_connection((host, port), timeout, self.source_address)
        try:
            return self.context.wrap_socket(connection, server_hostname=host)
        except OSError:
            connection.close()
            raise


def send_http(url, payload, bearer="", telegram=False):
    headers = {"Content-Type": "application/json", "User-Agent": "SmokePing Alerts/1.0"}
    if bearer:
        headers["Authorization"] = f"Bearer {bearer}"
    try:
        endpoint = urlsplit(url)
        client = http.client.HTTPSConnection if endpoint.scheme == "https" else http.client.HTTPConnection
        path = endpoint.path or "/"
        if endpoint.query:
            path += "?" + endpoint.query
        connection = client(endpoint.hostname, endpoint.port, timeout=8)
        connection._create_connection = notification_connection
        with closing(connection):
            connection.request("POST", path, settings.encode(payload).encode(), headers)
            with connection.getresponse() as response:
                status = response.status
                if not 200 <= status < 300:
                    raise DeliveryError(f"Endpoint returned HTTP {status}.", status in (408, 429) or status >= 500)
                if telegram and not json.loads(response.read(16384)).get("ok"):
                    raise DeliveryError("Telegram did not accept the message.")
    except (OSError, http.client.HTTPException):
        raise DeliveryError("Could not reach the notification endpoint.", True) from None
    except (ValueError, AttributeError):
        raise DeliveryError("The notification endpoint returned an invalid response.") from None


def send_email(config, payload):
    message = EmailMessage()
    message["From"] = config["sender"]
    message["To"] = ", ".join(config["recipients"])
    message["Subject"] = payload["subject"]
    message.set_content(payload["message"])
    server, port = config["server"], config["port"]
    context = ssl.create_default_context()
    try:
        if config["security"] == "tls":
            connection = NotificationSMTPTLS(server, port, timeout=8, context=context)
        else:
            connection = NotificationSMTP(server, port, timeout=8)
        with connection as smtp:
            if config["security"] == "starttls":
                smtp.starttls(context=context)
            if config["username"]:
                smtp.login(config["username"], config["password"])
            if smtp.send_message(message):
                raise DeliveryError("SMTP accepted only some recipients.")
    except smtplib.SMTPResponseException as error:
        raise DeliveryError(f"SMTP returned {error.smtp_code}.", 400 <= error.smtp_code < 500) from None
    except (smtplib.SMTPException, OSError):
        raise DeliveryError("Could not send through the SMTP server.", True) from None


def send(channel, payload):
    config = json.loads(channel["config"])
    kind = channel["kind"]
    if kind == "email":
        send_email(config, payload)
    elif kind == "telegram":
        text = (payload["subject"] + "\n\n" + payload["message"])[:4000]
        message = {"chat_id": config["chat_id"], "text": text}
        if config.get("thread_id"):
            message["message_thread_id"] = config["thread_id"]
        send_http(f"https://api.telegram.org/bot{config['bot_token']}/sendMessage", message, telegram=True)
    elif kind == "teams":
        card = {"type": "AdaptiveCard", "version": "1.2",
                "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                "body": [{"type": "TextBlock", "text": payload["subject"], "weight": "Bolder", "wrap": True},
                         {"type": "TextBlock", "text": payload["message"], "wrap": True}]}
        send_http(config["endpoint"], {"type": "message", "attachments": [
            {"contentType": "application/vnd.microsoft.card.adaptive", "contentUrl": None, "content": card},
        ]}, config.get("bearer", ""))
    else:
        send_http(config["endpoint"], payload, config.get("bearer", ""))


def deliver():
    now = int(time.time())
    with closing(connect()) as connection:
        job = connection.execute(
            "SELECT * FROM deliveries WHERE state='queued' AND next_try<=? ORDER BY next_try,id LIMIT 1", (now,)
        ).fetchone()
        if job is None:
            return False
        channel = connection.execute("SELECT * FROM channels WHERE id=?", (job["channel"],)).fetchone()
    error = None
    state = "sent"
    attempts = job["attempts"] + 1
    delay = 0
    if channel is None or (not channel["enabled"] and job["event"] != "test"):
        state, error = "skipped", "Channel unavailable or disabled."
    else:
        try:
            send(channel, json.loads(job["payload"]))
        except DeliveryError as failure:
            state, error = "failed", str(failure)
            if failure.retry and attempts < 3:
                state, delay = "queued", 30 * attempts
        except (ValueError, UnicodeError):
            state, error = "failed", "Invalid notification configuration."
    with closing(connect()) as connection, connection:
        connection.execute("UPDATE deliveries SET attempts=?,state=?,error=?,next_try=? WHERE id=?",
                           (attempts, state, error, now + delay, job["id"]))
    return True


def delivery_loop():
    while True:
        try:
            if deliver():
                continue
        except sqlite3.Error:
            print("Alert delivery database temporarily unavailable.", file=sys.stderr)
        time.sleep(2)


def run():
    with (settings.STATE / "alerts-worker.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        Thread(target=delivery_loop, daemon=True).start()
        cleanup_at = 0
        cache = {}
        while True:
            try:
                evaluate_targets(cache)
                now = int(time.time())
                if now >= cleanup_at:
                    with closing(connect()) as connection, connection:
                        removed = connection.execute(
                            "DELETE FROM deliveries WHERE id IN "
                            "(SELECT id FROM deliveries WHERE created<? ORDER BY id LIMIT 1000)", (now - 30 * 86400,)
                        ).rowcount
                    cleanup_at = now + (30 if removed == 1000 else 3600)
            except sqlite3.Error:
                print("Alert evaluation database temporarily unavailable.", file=sys.stderr)
            time.sleep(2)


if __name__ == "__main__":
    if sys.argv[1:] == ["init"]:
        initialize()
    else:
        run()
