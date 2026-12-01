# SmokePing Modern

SmokePing Modern is a free, self-hosted interface for investigating latency and packet loss. Search for a peer by name or IP, see the exchange and recent measurements, and compare traceroute replies around an incident. The collector and dashboard run in separate containers so a dashboard update can proceed while probes keep recording.

## Project origins and development

This project ports and modifies the SmokePing monitoring experience. It uses the original SmokePing engine and RRDtool archives, and builds on the LinuxServer.io SmokePing container. The dashboard, browser administration, incident summaries, traceroute comparisons, and split-service packaging are additions maintained here.

The modifications in this repository were coded using **OpenAI Codex**, with project direction and live testing by the maintainer. Upstream SmokePing, RRDtool, and LinuxServer.io retain credit for their respective work. This is an independent community project. [SmokePing](https://oss.oetiker.ch/smokeping/) · [SmokePing source](https://github.com/oetiker/SmokePing) · [LinuxServer.io container source](https://github.com/linuxserver/docker-smokeping) · [License](LICENSE)

## Try an incident before installing a collector

From this checkout, run the synthetic demo on a Docker host with Compose v2.

```sh
docker compose -f modern-ui/release/demo/compose.yaml up -d --build
```

Open [the local demo](http://127.0.0.1:28992/). Select the DNS resolver and inspect the changed hop. Compare the loss timeline with the recovery and decide which observations you would send to another engineer. The demo runs with example addresses in isolated containers. Stop it with `docker compose -f modern-ui/release/demo/compose.yaml down`.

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

Open [the dashboard](http://localhost:8080/smokeping/), enter the one-time code and choose an operator password. Select **Add your first host**, save its address, and wait for the capacity check. Run `docker compose restart smokeping` once to activate the proposal. The Hosts page shows when the first measurement arrives. The default interval is five minutes. Settings lets you change the timezone and probe cadence.

**Investigating a peer.** Start with current degradation, then inspect the plotted interval, sample coverage and trace timestamps. A reply gained or lost at a hop can reflect how a router answers probes. The comparison separately identifies a different responding IP or destination. Use **Share incident summary** to review the text before copying it into a ticket.

See the [operations guide](OPERATIONS.md) for HTTPS, upgrades, backup, restore and account recovery. Report reproducible issues in this repository's issue tracker. Include the architecture, image revision, and redacted steps. See [security reporting](SECURITY.md) for private reports.

[Beta release plan and checks](RELEASE.md)
