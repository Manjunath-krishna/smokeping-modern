"""Verify upgrade, backup restore, and rollback using disposable Compose projects."""
import argparse
import http.cookiejar
import json
import math
import os
from pathlib import Path
import secrets
import subprocess
import tarfile
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPCookieProcessor, Request, build_opener


COMPOSE = Path(__file__).with_name("compose.yaml")
HOST = "Release loopback"
ENDPOINT = "admin/alerts.cgi"
CHANNEL = "Disabled release fixture"


class Instance:
    def __init__(self, project, image, port, dashboard=None):
        compose = COMPOSE.with_name("compose.split.yaml") if dashboard else COMPOSE
        self.command = ["docker", "compose", "-f", str(compose), "-p", project]
        self.environment = os.environ | {
            "SMOKEPING_IMAGE": image,
            "SMOKEPING_COLLECTOR_IMAGE": image,
            "SMOKEPING_DASHBOARD_IMAGE": dashboard or "",
            "SMOKEPING_PORT": str(port),
            "SMOKEPING_PUBLIC_ORIGIN": "",
            "SMOKEPING_RRD_PROFILE": "",
            "SMOKEPING_ALLOW_PRIVATE_NOTIFICATIONS": "0",
        }
        self.base = f"http://127.0.0.1:{port}/smokeping/"
        self.opener = build_opener(HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def docker(self, *args, **options):
        options.setdefault("check", True)
        return subprocess.run(self.command + list(args), env=self.environment, **options)

    def inside(self, *args, source=None):
        return self.docker("exec", "-T", "--user", "abc", "smokeping", *args,
                           input=source, capture_output=True, text=True).stdout

    def request(self, path, payload=None, expected=200):
        headers = {"Content-Type": "application/json", "X-SmokePing-Admin": "1"} if payload is not None else {}
        data = json.dumps(payload).encode() if payload is not None else None
        try:
            reply = self.opener.open(Request(self.base + path, data, headers), timeout=8)
        except HTTPError as error:
            reply = error
        with reply:
            if reply.code != expected:
                raise AssertionError(f"{path} returned {reply.code}, expected {expected}")
            return json.load(reply)

    def start(self):
        self.docker("up", "-d", "--pull", "never", "--no-build")
        wait(lambda: self.request("admin/auth.cgi"))

    def restart(self):
        self.docker("restart", "smokeping")
        wait(lambda: self.request("admin/auth.cgi"))

    def login(self, password):
        result = self.request("admin/auth.cgi", {"action": "login", "password": password})
        assert result["role"] == "operator"

    def archive(self, path, restore=False):
        options = ("run", "--rm", "--no-deps", "-T", "--entrypoint", "tar", "smokeping", "-C", "/")
        if restore:
            with path.open("rb") as source:
                self.docker(*options, "-xzf", "-", stdin=source)
        else:
            with path.open("wb") as destination:
                self.docker(*options, "-czf", "-", "config", "data", stdout=destination)


def wait(check, timeout=60):
    deadline = time.monotonic() + timeout
    while True:
        try:
            return check()
        except (AssertionError, URLError, ConnectionError, TimeoutError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(1)


def find_host(instance):
    data = instance.request("admin/targets.cgi?active=1")
    hosts = [item for item in data["hosts"] if item["name"] == HOST]
    assert len(hosts) == 1 and hosts[0]["address"] == "127.0.0.1", "Expected the fixture host"
    return hosts[0]["id"]


def rrd_loss(instance, target, timestamp):
    # A known historical sample must survive, even as the collector writes newer samples.
    path = "/data/" + target.replace(".", "/") + ".rrd"
    data = instance.inside("rrdtool", "fetch", path, "AVERAGE", "--resolution", "15",
                           "--start", str(timestamp - 15), "--end", str(timestamp))
    lines = data.splitlines()
    column = lines[0].split().index("loss")
    for line in lines[1:]:
        epoch, _, fields = line.partition(":")
        if epoch.strip() == str(timestamp):
            value = float(fields.split()[column])
            assert math.isfinite(value), "Expected a retained RRD sample"
            return value
    raise AssertionError("Historical RRD timestamp is missing")


def seed(instance, password):
    code = instance.inside("python3", "/usr/local/lib/smokeping-admin/auth.py", "bootstrap-code").strip()
    result = instance.request("admin/auth.cgi", {"action": "setup", "password": password, "setup_code": code})
    assert result["role"] == "operator"
    instance.request("admin/settings.cgi", {
        "timezone": "Etc/UTC", "ping_interval": 15, "ping_count": 3, "trace_interval": 5,
        "retention": 30, "asn": None, "peeringdb_key": "", "clear_peeringdb_key": False,
    })
    instance.restart()
    instance.request("admin/targets.cgi", {
        "kind": "host", "action": "create", "name": HOST, "address": "127.0.0.1", "groups": [],
    }, expected=202)

    def staged():
        assert instance.request("admin/targets.cgi")["pending"], "The fixture did not pass preflight"

    wait(staged)
    instance.restart()
    target = wait(lambda: find_host(instance))

    def sample():
        status = instance.request("monitor.cgi?target=" + target)
        stamp = status["last_measurement"]
        assert status["step"] == 15 and stamp
        return stamp // 15 * 15, rrd_loss(instance, target, stamp // 15 * 15)

    timestamp, loss = wait(sample)
    program = """
import sys, time
sys.path.insert(0, '/usr/local/lib/smokeping-trace')
import history
history.store_check(sys.argv[1], '127.0.0.1', int(time.time()),
                    ('127.0.0.1', ['192.0.2.18', '127.0.0.1'], [0.8, 0.1], 'reached'))
"""
    instance.inside("python3", "-", target, source=program)
    instance.request(ENDPOINT, {"action": "save-channel", "kind": "webhook", "name": CHANNEL,
                                "endpoint": "https://example.test/release-fixture", "enabled": False})
    return target, timestamp, loss


def check_history(instance, password, baseline):
    target, timestamp, loss = baseline
    instance.login(password)
    assert find_host(instance) == target
    assert rrd_loss(instance, target, timestamp) == loss
    checks = instance.request("trace-history.cgi?target=" + target)["checks"]
    assert any(item["hops"] == ["192.0.2.18", "127.0.0.1"] for item in checks)
    channels = instance.request(ENDPOINT)["channels"]
    assert any(item["name"] == CHANNEL and not item["enabled"] for item in channels)
    assert instance.request("admin/settings.cgi")["active"]["trace_interval"] == 5


def verify(previous, candidate, port, previous_dashboard=None, candidate_dashboard=None):
    if previous == candidate and previous_dashboard == candidate_dashboard:
        raise ValueError("Use distinct previous and candidate image references")
    project = "smokeping-lifecycle-" + secrets.token_hex(4)
    password = secrets.token_urlsafe(24)
    original = Instance(project, previous, port, previous_dashboard)
    upgraded = Instance(project, candidate, port, candidate_dashboard)
    restored = Instance(project + "-restore", candidate, port, candidate_dashboard)
    rolled_back = Instance(project + "-rollback", previous, port, previous_dashboard)
    with TemporaryDirectory(prefix=project + "-") as directory:
        archive = Path(directory) / "pre-upgrade.tar.gz"
        try:
            original.start()
            baseline = seed(original, password)
            original.docker("stop")
            original.archive(archive)
            with tarfile.open(archive, "r:gz") as backup:
                assert {member.name.split("/", 1)[0] for member in backup} == {"config", "data"}

            upgraded.start()
            check_history(upgraded, password, baseline)
            upgraded.docker("stop")
            print("Existing-volume upgrade preserved an RRD sample, a trace, settings, and the disabled channel.", flush=True)

            restored.archive(archive, restore=True)
            restored.start()
            check_history(restored, password, baseline)
            restored.docker("stop")
            print("Fresh-volume restore passed on the candidate.", flush=True)

            rolled_back.archive(archive, restore=True)
            rolled_back.start()
            check_history(rolled_back, password, baseline)
            print("Fresh-volume rollback passed on the previous image.", flush=True)
        finally:
            for instance in (rolled_back, restored, original):
                instance.docker("down", "-v", check=False)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("previous_image")
    parser.add_argument("candidate_image")
    parser.add_argument("--port", default=28986, type=int)
    parser.add_argument("--previous-dashboard")
    parser.add_argument("--candidate-dashboard")
    args = parser.parse_args()
    verify(args.previous_image, args.candidate_image, args.port, args.previous_dashboard, args.candidate_dashboard)
