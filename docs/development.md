# Architecture and development

## From target configuration to a graph

The deployment has two services with different lifetimes. The collector image runs LinuxServer.io’s s6 initialization, SmokePing and the background workers. The dashboard image starts Apache against a private copy of the Apache configuration. The two containers share the config, data and runtime volumes. Restarting the dashboard alone leaves the probe schedule running. The dashboard needs write access to operator state for authenticated changes.

1. An operator submits a host change. The targets CGI validates the input and queues a request in SQLite.
2. The target worker renders a candidate Targets file in a temporary directory. The native Perl parser resolves includes and probe inheritance. The worker measures capacity, compares the configuration digest and stages the result.
3. On collector startup, settings, authentication and target state initialize. A saved target is validated again and activated. The worker publishes the searchable index and active catalog. The collector waits for its readiness marker before starting the upstream process.
4. SmokePing writes one RRD per measured archive. The target worker reads completed samples and updates the runtime snapshot. The trace scheduler records hops and timings separately. The alert worker evaluates enabled rules against samples and persists delivery jobs.
5. Apache checks the session, then serves a static resource, the native SmokePing page, or a CGI response. Browser scripts combine the catalog, snapshot, archive summaries and trace history. CGI reads of the precomputed catalog support conditional requests.

## Source map

All paths in this table are relative to `modern-ui/` unless otherwise indicated.

| Files | Responsibility |
| --- | --- |
| `Dockerfile`, `Dockerfile.split`, `dashboard-entrypoint.sh` | Pinned upstream image, package dependencies, collector/dashboard roles, filesystem setup, Apache config test and dashboard health check. |
| `install-theme.sh`, `export-targets.pl`, `favicon.png` | Patch the native template and ranking markup, install assets, export native graph sources, aliases, members and display periods. Check the upstream markup when updating the base image. |
| `navigation.js`, `dashboard.js`, `charts.js`, `modern-screen.css` | Search, session-aware navigation and groups, overview and target-page orchestration, canvas plotting and interactions, responsive page styles. Each mounted view owns an abort signal and disconnects its chart resize observer on navigation. |
| `admin/install.sh`, `admin/access.conf`, `admin/session-map.py` | Install the operator pages, register CGI handlers, enforce Apache resource access and look up session roles through a persistent rewrite-map process. |
| `admin/auth.py`, `login-redirect.cgi`, `login.html/js`, `help.html` (under `admin/`) | Bootstrap, password recovery, login, return navigation and operator/viewer sessions. `admin-auth.js` supplies authenticated fetch and JSON error handling to operator pages. |
| `admin/settings.py`, `admin/admin.cgi`, `admin/index.html`, `admin/admin.js` | Desired/active settings, timezone and timing validation, private runtime state, request parsing and General settings. The installer exposes `admin.cgi` as `settings.cgi`. |
| `admin/targets.py`, `catalog.py`, `inventory.pl`, `targets.html/js/cgi` (under `admin/`) | Native inventory, capacity checks, target change queue, group overlays, catalog and snapshot publication. The Perl helper accepts `inventory`, `probe` and `rrd` modes. |
| `admin/monitor.py`, `admin/monitor.cgi` | Sample freshness, trend snapshots, incident episodes, rankings and operator diagnostics. Installed at the dashboard root. |
| `admin/alerts.py`, `transports.py`, `alerts.html/js/cgi` (under `admin/`) | Rule inheritance, evaluations, incident peaks and delivery queue. Transports apply destination policy and send email, Telegram, Teams and webhook payloads. |
| `admin/rrd_rebuild.py`, `admin/rrd-rebuild.html/js/cgi` | Preview, schedule, stage, activate and recover RRD interval changes. |
| `admin/collector-run.sh`, `run-traceroute.sh`, `admin/run-*.sh` | s6 entrypoints for the upstream collector, trace scheduler, preflight, alerts and rebuild worker. |
| `trace/history.py`, `trace/route_history.py`, `trace/trace-history.cgi` | Schedule and persist observations, queue manual checks, compare successive routes and page through periods of observed stability. |
| `trace/measurements.py`, `trace/measurements.cgi`, `trace/enrichment.py` | Select RRD resolutions, aggregate chart series, resolve times and attach cached ASN/IX context. |
| `trace/traceroute.js`, `trace/apache.conf` | Display trace history and comparisons, register measurement and history CGI handlers. |
| `release/`, `.github/workflows/publish-candidate.yml` (workflow at repository root) | Disposable deployment tests, demo fixture and manually dispatched candidate publication. |
| Root `compose.yaml`, `.env.example`, `.gitattributes` | Production service wiring, source-build tag defaults and LF line endings for Linux build inputs. Root demo JPEGs illustrate the README. |

## Persistence and ownership

| Location inside the containers | Contents and writer |
| --- | --- |
| `/config` | Native SmokePing files including Targets, Database, Probes and Presentation. The collector activates saved configuration. |
| `/config/.smokeping-admin/settings.sqlite3` | Settings, role credentials, hashed bootstrap/session tokens, queued host edits, group overrides, RRD job and archive metadata. The web and worker processes share this database. |
| `/config/.smokeping-admin/alerts.sqlite3` | Channels and their private configuration, rules, default transports, per-host evaluation state, retained peaks and delivery attempts. Jobs advance from queued to sent, failed or skipped. |
| `/data` | Measured RRDs, including slave archives. Native dot-separated target IDs map to path components and aliases can resolve to another archive ID. |
| `/data/traceroute.sqlite3` | Routes deduplicated per target, timestamped checks, manual requests, observed addresses and enrichment backfill state. Successful checks and route-less failures both contribute to the history. |
| `/data/.smokeping-rrd-rebuild/<job-id>/` | Manifest and pre-operation originals used during restore or interruption recovery. |
| `/data/.network-enrichment/` | Cached exchange, membership and ASN datasets maintained by the collector. |
| `/run/smokeping-admin/` | Generated settings, timezone, readiness/rebuild gates, target index/catalog, monitor snapshot and trace metrics. These are regenerated during startup and collection. |

Keep config and data together for a restore. SQLite may use WAL sidecars while running. The consistent backup procedure stops both services. A change to the database schema must also handle existing rows and installations upgraded with populated volumes. [Backup and recovery](../OPERATIONS.md)

## Working on a change

Build the base image first, then build both split targets with that exact base. Python modules are copied as directories. A new top-level browser asset needs to appear in the base Dockerfile and theme installer, in dependency order. CGI wrappers add the installed library paths before calling their handler. Keep SQLite transactions short and perform slow subprocesses or network calls outside write transactions where possible. Publish a completed file by replacing a temporary file on the same filesystem when readers might observe it concurrently.

Run these checks from the project root. The unit tests use the standard library, temporary state and synthetic data. Linux is required to run the complete collector.

```sh
python3 modern-ui/release/test-runtime.py
python3 modern-ui/release/test-route-periods.py
python3 -m compileall -q modern-ui
find modern-ui -type f -name '*.js' -exec node --check {} \;
find modern-ui -type f -name '*.sh' -exec sh -n {} \;
docker compose --env-file .env.example config --quiet
```

Use the [release checks](../RELEASE.md) after a source build. The candidate verifier exercises bootstrap, sign-in, protected resources, conditional catalog reads and logout. The lifecycle verifier requires distinct previous and candidate image references and checks historical data through upgrade, fresh-volume restore and rollback. The demo verifier checks HTTP behavior, allowed files, container mounts, privilege settings and network isolation. Release scripts use Python assertions and must run with assertions enabled.

## Repeating the checks in WSL2

From PowerShell, enter the Ubuntu distribution with `wsl -d Ubuntu-26.04`. In Ubuntu, change to the mounted checkout (for this workspace, `/mnt/f/syncthing/codex/everywan/smokeping-modern`). The audit installed the Ubuntu Docker Engine, Buildx and Compose v2 packages. The following commands use the local images produced during the audit. Rebuild them after changing application code.

```sh
sudo docker build -t smokeping-modern:audit-base modern-ui
sudo docker build -f modern-ui/Dockerfile.split --build-arg BASE_IMAGE=smokeping-modern:audit-base --target collector -t smokeping-modern:audit-collector modern-ui
sudo docker build -f modern-ui/Dockerfile.split --build-arg BASE_IMAGE=smokeping-modern:audit-base --target dashboard -t smokeping-modern:audit-dashboard modern-ui
sudo python3 modern-ui/release/verify-candidate.py smokeping-modern:audit-collector --dashboard smokeping-modern:audit-dashboard --local
```

The verifier allocates its own Compose project, creates a temporary operator and viewer and removes its containers and volumes on exit. Run it with an available loopback port (default 28991, configurable via `--port`).

## Static demo and release pipeline

The demo under `release/demo/` uses three browser assets and synthetic observations. Its container setup uses a static server on an internal network and a separate loopback ingress. Its Compose project can be validated without running the monitoring stack. It has no accounts, databases or probes.

The candidate workflow validates the RC tag, builds AMD64 images with their source revision, generates provenance and SBOM attestations, and pushes to GHCR. A separate job verifies the published image pair by digest with an empty Docker client configuration. Local builds and tests do not publish a release. Use the [release plan](../RELEASE.md) for the independent installation, provider delivery and accessibility checks.
