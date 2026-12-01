"""Verify the local Compose demo's HTTP surface and Docker isolation."""
from http.client import HTTPConnection
import json
from pathlib import Path
import subprocess

DEMO = Path(__file__).with_name("demo")


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True)


def fetch(path, method="GET"):
    connection = HTTPConnection("127.0.0.1", 28992, timeout=5)
    try:
        connection.request(method, path)
        with connection.getresponse() as reply:
            return reply.status, dict(reply.getheaders()), reply.read()
    finally:
        connection.close()


def verify_http():
    assets = {
        "/": "text/html",
        "/index.html": "text/html",
        "/demo.css": "text/css",
        "/demo.js": "javascript",
        "/?target=dns&range=6": "text/html",
    }
    for path, content_type in assets.items():
        status, headers, body = fetch(path)
        assert status == 200 and content_type in headers["Content-Type"] and body, path
        assert "Set-Cookie" not in headers, path
        policy = headers["Content-Security-Policy"]
        assert all(value in policy for value in ("default-src 'none'", "connect-src 'none'", "form-action 'none'")), path
        status, _, head = fetch(path, "HEAD")
        assert status == 200 and not head, path

    for path in (
        "/smokeping/", "/smokeping/admin/auth.cgi", "/smokeping/admin/settings.cgi", "/smokeping/admin/targets.cgi?active=1",
        "/smokeping/admin/alerts.cgi", "/smokeping/trace-history.cgi", "/smokeping/js/target-index.json",
        "/.env", "/config/Targets", "/data/traceroute.sqlite3", "/var/run/docker.sock",
    ):
        assert fetch(path)[0] == 404, path
    for method in ("POST", "PUT", "PATCH", "DELETE", "OPTIONS"):
        assert fetch("/", method)[0] == 405, method


def verify_docker():
    services = {}
    for service in ("demo", "ingress"):
        id = docker("compose", "-f", str(DEMO / "compose.yaml"), "ps", "-q", service).strip()
        assert id, service
        info, = json.loads(docker("inspect", id))
        host = info["HostConfig"]
        assert info["Config"]["User"] == "101:101" and host["ReadonlyRootfs"], service
        assert host["CapDrop"] == ["ALL"] and "no-new-privileges:true" in host["SecurityOpt"], service
        assert not info["Mounts"] and not host["Privileged"], service
        assert set(host["Tmpfs"]) == {"/tmp"}, service
        services[service] = info

    demo = services["demo"]
    networks = demo["NetworkSettings"]["Networks"]
    assert len(networks) == 1 and not any(demo["NetworkSettings"]["Ports"].values())
    network, = networks.values()
    inspected, = json.loads(docker("network", "inspect", network["NetworkID"]))
    assert inspected["Internal"] and len(inspected["Containers"]) == 2
    assert set(docker("exec", demo["Id"], "ls", "-1", "/srv/demo").splitlines()) == {"index.html", "demo.css", "demo.js"}
    routes = docker("exec", demo["Id"], "cat", "/proc/net/route").splitlines()[1:]
    assert all(row.split()[1] != "00000000" for row in routes), "Demo has an IPv4 default route"

    ports = services["ingress"]["NetworkSettings"]["Ports"]
    assert ports["8080/tcp"] == [{"HostIp": "127.0.0.1", "HostPort": "28992"}]


if __name__ == "__main__":
    verify_http()
    verify_docker()
    print("Demo HTTP allowlist, denied writes, static assets, and Docker isolation passed.")
