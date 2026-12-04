"""Pull and verify a release candidate in disposable Compose volumes."""
import argparse
import http.cookiejar
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import build_opener, HTTPCookieProcessor, HTTPRedirectHandler, Request


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def verify(image, port, dashboard=None, local=False):
    compose_file = Path(__file__).with_name("compose.split.yaml" if dashboard else "compose.yaml")
    project = f"smokeping-verify-{secrets.token_hex(4)}"
    compose = ["docker", "compose", "-f", str(compose_file), "-p", project]
    env = os.environ | {
        "SMOKEPING_IMAGE": image,
        "SMOKEPING_COLLECTOR_IMAGE": image,
        "SMOKEPING_DASHBOARD_IMAGE": dashboard or "",
        "SMOKEPING_PORT": str(port),
        "SMOKEPING_PUBLIC_ORIGIN": "",
        "SMOKEPING_ALLOW_PRIVATE_NOTIFICATIONS": "0",
    }

    def docker(*args, capture=False):
        return subprocess.run(compose + list(args), env=env, check=True, text=True, capture_output=capture).stdout

    base = f"http://127.0.0.1:{port}/smokeping/"
    opener = build_opener(NoRedirect(), HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def check(path, expected, payload=None, headers=None, cache="no-store"):
        request_headers = headers or {}
        if payload is not None:
            request_headers = request_headers | {"Content-Type": "application/json", "X-SmokePing-Admin": "1"}
        request = Request(base + path, data=json.dumps(payload).encode() if payload is not None else None,
                          headers=request_headers)
        try:
            response = opener.open(request, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            if response.code != expected:
                raise AssertionError(f"{path} returned HTTP {response.code}, expected {expected}")
            if cache not in response.headers.get("Cache-Control", ""):
                raise AssertionError(f"{path} is missing the {cache} cache policy")
            return response.headers, response.read()

    try:
        if not local:
            docker("pull")
        docker("up", "-d", "--no-build", "--pull", "never")
        deadline = time.monotonic() + 60
        while True:
            try:
                _, body = check("admin/auth.cgi", 200)
                break
            except (URLError, ConnectionError, TimeoutError, AssertionError):
                if time.monotonic() >= deadline:
                    docker("logs", "--tail", "40", "smokeping")
                    raise
                time.sleep(1)
        assert not json.loads(body)["initialized"], "Expected fresh configuration"

        for path in ("js/target-index.json", "js/target-catalog.json", "cache/rrdtool.png", "admin/targets.cgi?active=1",
                     "trace-history.cgi?target=Local", "measurements.cgi", "monitor.cgi", "admin/settings.cgi"):
            check(path, 401)
        check("admin/help.html", 200)
        deep_link = "smokeping.cgi?target=Local&displaymode=n"
        headers, _ = check(deep_link, 302, headers={"Accept": "text/html"})
        assert parse_qs(urlsplit(headers["Location"]).query)["return"] == ["/smokeping/" + deep_link]

        password = secrets.token_urlsafe(24)
        setup = {"action": "setup", "password": password}
        check("admin/auth.cgi", 403, setup)
        command = ("exec", "-T", "--user", "abc", "smokeping", "python3",
                   "/usr/local/lib/smokeping-admin/auth.py", "bootstrap-code")
        code = docker(*command, capture=True).strip()
        current_code = docker(*command, capture=True).strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]{43}", current_code):
            raise AssertionError("The setup command did not return a code")
        check("admin/auth.cgi", 403, setup | {"setup_code": code})
        headers, body = check("admin/auth.cgi", 200, setup | {"setup_code": current_code})
        assert json.loads(body)["role"] == "operator"
        assert all(flag in headers["Set-Cookie"] for flag in ("HttpOnly", "SameSite=Strict", "Path=/smokeping/"))
        check("admin/auth.cgi", 409, setup | {"setup_code": current_code})
        _, body = check("admin/settings.cgi", 200)
        assert "Asia/Kolkata" in json.loads(body)["timezones"]
        check("js/target-index.json", 200)
        check("js/investigations.js", 200)
        check("admin/alerts.cgi?explain=unknown", 404)
        deadline = time.monotonic() + 10
        while True:
            try:
                headers, body = check("js/target-catalog.json", 200, cache="no-cache")
                break
            except AssertionError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(1)
        assert re.fullmatch(r"[a-f0-9]{64}", json.loads(body)["version"])
        catalog = "admin/targets.cgi?active=1"
        headers, _ = check(catalog, 200, cache="no-cache")
        validator = {"If-None-Match": headers["ETag"]}
        _, body = check(catalog, 304, headers=validator, cache="no-cache")
        assert not body
        check("admin/auth.cgi", 200, {"action": "logout"})
        check(catalog, 401, headers=validator)
        check("js/target-index.json", 401)
        check("admin/auth.cgi", 200, {"action": "login", "password": password})
        viewer_password = secrets.token_urlsafe(24)
        check("admin/auth.cgi", 200, {"action": "set-viewer-password", "password": password,
                                      "new_password": viewer_password, "confirm_password": viewer_password})
        check("admin/auth.cgi", 200, {"action": "logout"})
        _, body = check("admin/auth.cgi", 200, {"action": "login", "role": "viewer", "password": viewer_password})
        assert json.loads(body)["role"] == "viewer"
        check(catalog, 200, cache="no-cache")
        check("monitor.cgi?overview=targets", 200)
        check("monitor.cgi?diagnostics=1", 403)
        check("admin/settings.cgi", 403)
        check("admin/alerts.cgi", 403)
        check("admin/alerts.cgi?explain=unknown", 403)
        check("admin/targets.cgi", 403, {"action": "discard"})
        check("admin/auth.cgi", 200, {"action": "logout"})
        print("Candidate bootstrap, role access, catalog revalidation and sign-out passed.")
    finally:
        docker("down", "-v")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image")
    parser.add_argument("--port", type=int, default=28991)
    parser.add_argument("--dashboard")
    parser.add_argument("--local", action="store_true", help="Use locally built images")
    arguments = parser.parse_args()
    verify(arguments.image, arguments.port, arguments.dashboard, arguments.local)
