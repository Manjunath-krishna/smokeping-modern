# SmokePing Modern

Investigate latency, packet loss, and traceroute changes from a self-hosted dashboard. [Try the read-only demo](#try-the-read-only-demo) for a simulated incident, or [install the beta](#install-the-beta-with-docker-compose) to measure your own network.

![Read-only demo showing the DNS resolver latency graph, 25% peak loss, and the alert and recovery timeline](demo-latency.jpg)

## Documentation

| Task | Guide |
| --- | --- |
| Configure collection, hosts, alerts and tracing | [Operator handbook](docs/operator.md) |
| Understand processes, storage and the source tree | [Architecture and development](docs/development.md) |
| Integrate with the dashboard or diagnose a request | [HTTP interface](docs/http.md) |
| Run behind HTTPS, upgrade or restore | [Operations](OPERATIONS.md) |
| Reproduce release checks | [Release verification](RELEASE.md) |
| Review this maintenance pass and its coverage | [Code audit](docs/audit.md) |
| Report a vulnerability | [Security reporting](SECURITY.md) |

## Try the read-only demo

You need curl, Python 3, and a browser. From a terminal on your own computer, download the three static demo files and serve them on loopback:

```sh
mkdir smokeping-demo && cd smokeping-demo
demo=https://raw.githubusercontent.com/Manjunath-krishna/smokeping-modern/v0.1.0-rc.1/modern-ui/release/demo
for file in index.html demo.css demo.js; do
  curl -fsSLO "$demo/$file" || exit 1
done
python3 -m http.server 28992 --bind 127.0.0.1
```

Open [the demo](http://127.0.0.1:28992/), choose **DNS resolver**, then **Inspect the changed hop**. All measurements and addresses are examples. The demo runs without an account or collector. Press Ctrl+C in the terminal to stop it.

## Install the beta with Docker Compose

Use a Linux AMD64 Docker host with Compose v2 and curl. The collector and dashboard images are public. From a new installation directory, download the beta Compose file and pull the two verified images:

```sh
mkdir smokeping-beta && cd smokeping-beta
curl -fsSLo compose.yaml https://raw.githubusercontent.com/Manjunath-krishna/smokeping-modern/v0.1.0-rc.1/compose.yaml
cat > .env <<'EOF'
SMOKEPING_COLLECTOR_IMAGE=ghcr.io/manjunath-krishna/smokeping-modern-collector@sha256:8ebe2be24757fb452eca54cc96988002712dae428521df30b3ec07e370fe69d1
SMOKEPING_DASHBOARD_IMAGE=ghcr.io/manjunath-krishna/smokeping-modern-dashboard@sha256:6acefbe447d0a16d9bb2471c58d33c0b849b6c8c86d2d75893b665e1e8b712e3
EOF
docker compose pull
docker compose up -d --wait
docker compose exec --user abc smokeping python3 /usr/local/lib/smokeping-admin/auth.py bootstrap-code
```

1. Open [the dashboard](http://127.0.0.1:8080/smokeping/) on the Docker host. Enter the one-time code from the terminal and create your operator password. For a remote host, use an SSH tunnel or the HTTPS reverse proxy described in the [operations guide](OPERATIONS.md).
2. Choose **Add your first host**, enter a name and a reachable address, and save. Wait for the capacity check to report that the host is ready to activate.
3. Run `docker compose restart smokeping` from the installation directory. Open **Hosts** and look for **First measurement received**. Allow a full default five-minute measurement interval after activation.

Use `docker compose stop` to stop monitoring and `docker compose up -d` to resume with your data. [Beta release and build verification](https://github.com/Manjunath-krishna/smokeping-modern/releases/tag/v0.1.0-rc.1)

## Traceroute comparison

The route comparison highlights hop 3 switching from the original upstream to the alternate while the destination stays the same.

![Before-and-after traceroutes with the changed upstream at hop 3 highlighted](demo-route.jpg)

## Project origins and development

This project ports and modifies the SmokePing monitoring experience. It uses the original SmokePing engine and RRDtool archives, and builds on the LinuxServer.io SmokePing container. The dashboard, browser administration, incident summaries, traceroute comparisons, and split-service packaging are additions maintained here.

The modifications in this repository were coded using **OpenAI Codex**, with project direction and live testing by the maintainer. Upstream SmokePing, RRDtool, and LinuxServer.io retain credit for their respective work. This is an independent community project. [SmokePing](https://oss.oetiker.ch/smokeping/) · [SmokePing source](https://github.com/oetiker/SmokePing) · [LinuxServer.io container source](https://github.com/linuxserver/docker-smokeping) · [License](LICENSE)

## Install from source

The beta build and recovery checks target Linux on AMD64. Run these commands from the repository root. Set TZ to your local IANA timezone before startup if desired.

```sh
cp .env.example .env
docker build -t smokeping-modern:base modern-ui
docker build -f modern-ui/Dockerfile.split --build-arg BASE_IMAGE=smokeping-modern:base --target collector -t smokeping-modern:collector-local modern-ui
docker build -f modern-ui/Dockerfile.split --build-arg BASE_IMAGE=smokeping-modern:base --target dashboard -t smokeping-modern:dashboard-local modern-ui
docker compose up -d
docker compose exec --user abc smokeping python3 /usr/local/lib/smokeping-admin/auth.py bootstrap-code
```

**Investigating a peer.** Start with current degradation, then inspect the plotted interval, sample coverage and trace timestamps. A reply gained or lost at a hop can reflect how a router answers probes. The comparison separately identifies a different responding IP or destination. Use **Share incident summary** to review the text before copying it into a ticket.

See the [operations guide](OPERATIONS.md) for HTTPS, upgrades, backup, restore and account recovery. Report reproducible issues in this repository's issue tracker. Include the architecture, image revision, and redacted steps. See [security reporting](SECURITY.md) for private reports.

[Beta release plan and checks](RELEASE.md)
