"""Manage operator bootstrap, role passwords, session cookies and request origins."""

import getpass
import hashlib
import hmac
import http.cookies
import os
import re
import secrets
import sqlite3
import sys
import time
from contextlib import closing
from ipaddress import IPv6Address
from urllib.parse import urlsplit

import settings

COOKIE = "smokeping_session"
ROLES = {"operator": "admin_account", "viewer": "viewer_account"}
BOOTSTRAP_SECONDS = 900
HOURS = 12
SESSION_SECONDS = HOURS * 3600
PUBLIC_ORIGIN = re.compile(r"https://(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::[0-9]{1,5})?")
DOMAIN_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
SCHEMA = """
CREATE TABLE IF NOT EXISTS admin_account (
    id INTEGER PRIMARY KEY CHECK (id=1), salt BLOB NOT NULL, password_hash BLOB NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS viewer_account (
    id INTEGER PRIMARY KEY CHECK (id=1), salt BLOB NOT NULL, password_hash BLOB NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS admin_bootstrap (
    id INTEGER PRIMARY KEY CHECK (id=1), digest BLOB NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_sessions (
    digest BLOB PRIMARY KEY, expires INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'operator'
);
"""


def initialize():
    with closing(settings.connect()) as db, db:
        db.executescript(SCHEMA)
        if "role" not in {column[1] for column in db.execute("PRAGMA table_info(admin_sessions)")}:
            db.execute("ALTER TABLE admin_sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'operator'")
            db.execute("DELETE FROM admin_sessions")


def digest(value):
    return hashlib.sha256(value.encode()).digest()


def hash_password(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 600_000)


def cookie_token():
    cookies = http.cookies.SimpleCookie()
    try:
        cookies.load(os.getenv("HTTP_COOKIE", ""))
    except http.cookies.CookieError:
        return None
    token = cookies[COOKIE].value if COOKIE in cookies else ""
    return token if TOKEN.fullmatch(token) else None


def session_role(db, token):
    if not token or not TOKEN.fullmatch(token):
        return None
    row = db.execute("SELECT role FROM admin_sessions WHERE digest=? AND expires>?",
                     (digest(token), int(time.time()))).fetchone()
    return row[0] if row and row[0] in ROLES else None


def require_viewer():
    with closing(settings.connect()) as db:
        role = session_role(db, cookie_token())
    if not role:
        raise settings.RequestError("401 Unauthorized", "Sign in to view SmokePing.")
    return role


def require_session():
    if require_viewer() != "operator":
        raise settings.RequestError("403 Forbidden", "Operator access is required.")


def account_exists(db, role="operator"):
    return bool(db.execute(f"SELECT 1 FROM {ROLES[role]} WHERE id=1").fetchone())


def normalize_origin(origin):
    """Validate and canonicalize an absolute HTTPS origin for cookies and redirects."""
    if len(origin) > 300 or not PUBLIC_ORIGIN.fullmatch(origin):
        raise ValueError("Enter an HTTPS domain with an optional port and no path.")
    parsed = urlsplit(origin)
    host = parsed.hostname
    port = parsed.port
    if not host or port == 0:
        raise ValueError("Enter a valid host and port.")
    if ":" in host:
        host = f"[{IPv6Address(host)}]"
    elif len(host) > 253 or not all(DOMAIN_LABEL.fullmatch(label) for label in host.split(".")):
        raise ValueError("Enter a valid domain name.")
    return "https://" + host + (f":{port}" if port not in (None, 443) else "")


def configured_origin():
    value = os.getenv("SMOKEPING_PUBLIC_ORIGIN", "")
    if not value:
        try:
            value = (settings.STATE / "sign-in-origin").read_text().strip()
        except FileNotFoundError:
            return ""
    return normalize_origin(value) if value else ""


def save_origin(value):
    if os.getenv("SMOKEPING_PUBLIC_ORIGIN"):
        raise ValueError("The sign-in domain is managed by SMOKEPING_PUBLIC_ORIGIN in the container.")
    if not isinstance(value, str):
        raise ValueError("Enter a domain name.")
    value = value.strip()
    if value:
        origin = value if "://" in value else "https://" + value
        value = normalize_origin(origin.removesuffix("/").lower())
    settings.atomic_write(settings.STATE / "sign-in-origin", value)
    return value


def tls():
    return bool(configured_origin()) or os.getenv("HTTPS", "").lower() in ("on", "1")


def verify_origin():
    host = os.getenv("HTTP_HOST", "")
    origin = os.getenv("HTTP_ORIGIN", "")
    expected = configured_origin()
    if expected:
        try:
            matches = normalize_origin("https://" + host) == expected and (
                not origin or normalize_origin(origin.lower()) == expected
            )
        except ValueError:
            matches = False
    else:
        scheme = "https" if tls() else "http"
        matches = bool(host) and (not origin or origin.lower() == f"{scheme}://{host.lower()}")
    if not matches:
        raise settings.RequestError("403 Forbidden", "Open SmokePing directly from its own address.")


def issue(db, role):
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    db.execute("DELETE FROM admin_sessions WHERE expires<=?", (now,))
    db.execute("INSERT INTO admin_sessions (digest,expires,role) VALUES (?,?,?)",
               (digest(token), now + SESSION_SECONDS, role))
    return token


def new_password(data):
    password = data.get("new_password")
    if not isinstance(password, str) or not 12 <= len(password) <= 256:
        raise ValueError("Use 12 to 256 characters for the password.")
    if password != data.get("confirm_password"):
        raise ValueError("The new passwords do not match.")
    return password


def replace_password(db, password, role="operator"):
    salt = secrets.token_bytes(16)
    db.execute(f"""
        INSERT INTO {ROLES[role]} (id,salt,password_hash) VALUES (1,?,?)
        ON CONFLICT(id) DO UPDATE SET salt=excluded.salt,password_hash=excluded.password_hash,failures=0,next_attempt=0
    """, (salt, hash_password(password, salt)))
    db.execute("DELETE FROM admin_sessions WHERE role=?", (role,))


def check_password(db, password, role):
    table = ROLES[role]
    row = db.execute(f"SELECT salt,password_hash,failures,next_attempt FROM {table} WHERE id=1").fetchone()
    if row is None:
        return False
    salt, expected, failures, next_attempt = row
    now = int(time.time())
    if next_attempt > now:
        raise settings.RequestError("429 Too Many Requests", "Too many attempts. Wait a moment and try again.")
    if not hmac.compare_digest(expected, hash_password(password, salt)):
        failures += 1
        delay = min(60, 2 ** min(6, failures - 4)) if failures >= 5 else 0
        db.execute(f"UPDATE {table} SET failures=?,next_attempt=? WHERE id=1", (failures, now + delay))
        return False
    db.execute(f"UPDATE {table} SET failures=0,next_attempt=0 WHERE id=1")
    return True


def authenticate(db, data):
    if not isinstance(data, dict):
        raise ValueError("Expected sign-in details.")
    action = data.get("action")
    verify_origin()
    token = cookie_token()
    if action == "logout":
        if token:
            db.execute("DELETE FROM admin_sessions WHERE digest=?", (digest(token),))
        return "", None, None
    role = data.get("role", "operator") if action == "login" else "operator"
    if not isinstance(role, str) or role not in ROLES:
        raise ValueError("Choose Operator or Viewer.")
    password = data.get("password")
    if not isinstance(password, str) or not 1 <= len(password) <= 256:
        raise ValueError("Enter a password of up to 256 characters.")
    if action == "setup":
        if account_exists(db):
            raise settings.RequestError("409 Conflict", "An operator account already exists. Sign in instead.")
        code = data.get("setup_code")
        row = db.execute("SELECT digest,expires FROM admin_bootstrap WHERE id=1").fetchone()
        if (not isinstance(code, str) or not TOKEN.fullmatch(code) or not row or row[1] <= time.time()
                or not hmac.compare_digest(row[0], digest(code))):
            raise settings.RequestError("403 Forbidden", "Enter a valid one-time setup code. Open Help for the terminal command.")
        replace_password(db, new_password({"new_password": password, "confirm_password": password}))
        db.execute("DELETE FROM admin_bootstrap")
        return issue(db, role), role, None
    if action not in ("login", "change-password", "set-viewer-password"):
        raise ValueError("Choose a sign-in action.")
    if action != "login" and session_role(db, token) != "operator":
        raise settings.RequestError("403 Forbidden", "Operator access is required to change this password.")
    if not check_password(db, password, role):
        return None, None, "The password is incorrect."
    if action == "set-viewer-password":
        replace_password(db, new_password(data), "viewer")
        return None, role, None
    if action == "change-password":
        replacement = new_password(data)
        if password == replacement:
            raise ValueError("Choose a password different from the current password.")
        replace_password(db, replacement)
        return "", None, None
    if token:
        db.execute("DELETE FROM admin_sessions WHERE digest=?", (digest(token),))
    return issue(db, role), role, None


def bootstrap_from_terminal():
    with closing(settings.connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if account_exists(db):
            raise ValueError("The operator account is already set up. Use reset-password for recovery.")
        code = secrets.token_urlsafe(32)
        db.execute("INSERT OR REPLACE INTO admin_bootstrap VALUES (1,?,?)",
                   (digest(code), int(time.time()) + BOOTSTRAP_SECONDS))
    print(code)


def password_from_terminal(role):
    if not sys.stdin.isatty():
        raise ValueError("Run the password command from an interactive terminal.")
    password = new_password({
        "new_password": getpass.getpass(f"New {role} password: "),
        "confirm_password": getpass.getpass("Confirm new password: "),
    })
    with closing(settings.connect()) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if not account_exists(db):
            raise ValueError("Create the operator account first using bootstrap-code.")
        replace_password(db, password, role)
    print(f"The {role} password was saved and its existing sessions were revoked.")


def account_status(db, role):
    return {"initialized": account_exists(db), "viewer_available": account_exists(db, "viewer"),
            "authenticated": bool(role), "role": role}


def response(code, data, cookie=None):
    headers = [f"Status: {code}", "Content-Type: application/json", "Cache-Control: no-store"]
    if cookie is not None:
        secure = "; Secure" if tls() else ""
        lifetime = SESSION_SECONDS if cookie else 0
        headers.append(f"Set-Cookie: {COOKIE}={cookie}; Path=/smokeping/; HttpOnly; SameSite=Strict; Max-Age={lifetime}{secure}")
    sys.stdout.write("\r\n".join(headers) + "\r\n\r\n" + settings.encode(data))


def cgi_main():
    try:
        with closing(settings.connect()) as db:
            method = os.getenv("REQUEST_METHOD", "GET")
            if method == "GET":
                response("200 OK", account_status(db, session_role(db, cookie_token())))
            elif method == "POST":
                data = settings.request_json()
                with db:
                    db.execute("BEGIN IMMEDIATE")
                    token, role, error = authenticate(db, data)
                    status = account_status(db, role)
                if error:
                    response("401 Unauthorized", status | {"error": error})
                else:
                    response("200 OK", status, token)
            else:
                response("405 Method Not Allowed", {"error": "Unsupported request."})
    except settings.RequestError as error:
        response(error.status, {"error": str(error)})
    except (ValueError, UnicodeError) as error:
        response("400 Bad Request", {"error": str(error)})
    except (OSError, sqlite3.Error):
        response("503 Service Unavailable", {"error": "Admin sign-in is temporarily unavailable."})


if __name__ == "__main__":
    try:
        args = sys.argv[1:]
        if args == ["bootstrap-code"]:
            bootstrap_from_terminal()
        elif args == ["reset-password"]:
            password_from_terminal("operator")
        elif args == ["set-viewer-password"]:
            password_from_terminal("viewer")
        elif args == ["validate-origin"]:
            configured_origin()
        elif not args:
            initialize()
        else:
            raise ValueError("Expected bootstrap-code, reset-password, or set-viewer-password.")
    except (ValueError, OSError, sqlite3.Error) as error:
        raise SystemExit(str(error)) from None
