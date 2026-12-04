"""Deliver a rendered notification using the installation's outbound address policy."""

import http.client
import ipaddress
import json
import os
import smtplib
import socket
import ssl
import time
from contextlib import closing
from email.message import EmailMessage
from urllib.parse import urlsplit

import settings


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
