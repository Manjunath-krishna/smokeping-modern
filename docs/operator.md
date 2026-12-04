# Operator handbook

Use the installation steps in the [README](../README.md) for a fresh deployment. The service names used here match the root Compose file. Run commands from the directory containing that file and keep the same Compose project name to reattach existing volumes.

## Deployment configuration

Compose reads these values from the invoking shell or the installation’s `.env`. Recreate the affected service with `docker compose up -d` after changing its environment. A plain restart reuses the existing environment.

| Variable | Default in root Compose | Purpose |
| --- | --- | --- |
| SMOKEPING_COLLECTOR_IMAGE | Required | Image reference for probes and workers. The source build uses the local collector tag from `.env.example`. |
| SMOKEPING_DASHBOARD_IMAGE | Required | Matching Apache and UI image. Use the pair of digests recorded for a published release. |
| SMOKEPING_PORT | 8080 | Port on the Docker host’s loopback interface. |
| PUID, PGID | 911 each | Numeric UID and GID for the container account `abc`. Both roles need access to the same volumes. |
| TZ | Etc/UTC | Initial timezone. General settings control the active display and collector timezone after setup. |
| SMOKEPING_NETWORK_NAME | Empty | Label for the monitored network in the overview. |
| SMOKEPING_PROBE_LOCATION | Empty | Location label for the collector. |
| SMOKEPING_PUBLIC_ORIGIN | Empty | External HTTPS origin such as `https://monitor.example.org`. Preserve the Host header at the proxy. An environment value takes precedence over the saved sign-in domain. |
| SMOKEPING_RRD_PROFILE | Empty | `compact` shortens stock archive retention on a pristine installation using stock Targets and Database files. Existing archives retain their layout. |
| SMOKEPING_ALLOW_PRIVATE_NOTIFICATIONS | 0 | Set to `1` when a configured SMTP server or webhook needs a private address. Unspecified and multicast destinations stay blocked. |

The collector also reads `TRACEROUTE_INTERVAL_MINUTES` (5 or 10, default 10) and `TRACEROUTE_RETENTION_DAYS` (30 or 60, default 30) as initial defaults. The 30-second `TRACEROUTE_TEST_INTERVAL_SECONDS` override is for test runs. To pass any of these through the root Compose deployment, add it to the service environment in a Compose override. The General page manages the normal interval and retention. `MASTER_URL` denotes an upstream remote-master configuration and disables managed ping timing.

## Accounts and access

On a new installation generate a bootstrap code using the README command, open the dashboard, and enter a password of 12–256 characters. Each new code replaces its predecessor and expires in 15 minutes. Sessions last 12 hours. Operators can set the shared viewer password in General. Viewers can read dashboards, graphs and route history. Manual traces and changes to monitoring require operator access. Password rotation revokes sessions for the affected role.

For recovery or viewer setup, run one of the following in an interactive terminal. Enter passwords at the prompt.

```sh
docker compose exec --user abc smokeping python3 /usr/local/lib/smokeping-admin/auth.py reset-password
docker compose exec --user abc smokeping python3 /usr/local/lib/smokeping-admin/auth.py set-viewer-password
```

## Hosts, groups and collection timing

1. Open Hosts, choose a name and enter a hostname or IP. An IPv6 address selects FPing6. For a hostname choose the IPv6 option if appropriate.
2. Save and follow the capacity check. It measures probe cycles and traceroutes with five seconds of headroom. A rejection leaves the live Targets file in service. Review the measured time before changing the schedule.
3. Restart the collector after the change is saved. Allow a full ping interval for the first completed sample. Verify the host and its last measurement in the overview.
4. Organize the host in Groups. A host can belong to several groups that reference the same measurement archive. Editing group assignments for an existing host can take effect without a probe restart.

An operator can discard pending host changes before activation. The worker checks for concurrent changes to its configuration and reports conflicts. Native targets defined inside custom include files may require editing the owning configuration. Removing a monitored host retires its identifier so later hosts do not inherit its history.

In General, the supported ping interval is 5–86400 seconds and the ping count is 3–100. Existing RRDs, disabled archives, custom layouts and remote-master setups can lock direct edits. Saved collection settings activate during collector startup. Review the active and pending values after restarting.

## Investigating an incident

Start at the overview and open a host or group. Look at the archive coverage, latest measurement and interval shown on the graph. A stale sample is at least two probe intervals old. Missing values leave gaps. Loss is a percentage of the batch. Wide graphs group samples and retain peak loss per plotted interval. Maximum RTT and standard deviation require native ping slots. Coarser archives use the median series.

Use the time fields or drag across a graph to investigate a range. A local time that occurs twice during a clock change needs an explicit UTC offset. Compare check timestamps and responding addresses in Traceroute history. A reply gained or lost can reflect router response behavior. Route periods summarize consecutive observations, preserve partial evidence and mark gaps. Manual traces share four collector slots with scheduled traces. The manual queue holds eight targets and enforces a per-target cooldown of 30 seconds and twelve requests per minute across the installation.

### Comparing peers and sharing evidence

Open a measured target, select a preset or custom range, then expand **Compare peers**. The graph retains the selected target and accepts up to two additional peers. The initial choices use the same exchange and a different exchange where possible, with native target groups as a fallback. Both comparison requests use the exact start and end of the target graph. Review the coverage beside each peer before interpreting a gap. Select a peer in the chart legend to inspect its line separately.

Target graphs mark the first archive interval with observed loss and the first subsequent zero-loss interval in the selected window. At coarse archive resolutions these are interval boundaries. A gap contains no evidence of recovery. The graph also marks up to eight recent observed route changes in the window. Partial hop replies can change between checks.

Expand **Share incident summary** on the graph to copy its UTC time window, loss and latency coverage, measured averages, observed events and graph link. The overview’s existing incident summary includes these observations alongside the recorded alert and recovery times.

Operators can expand **Why did this host alert?** beside collection status. Each metric shows whether rules are inherited, overridden, muted or unconfigured. Active rules show their threshold, current value, recorded evaluator state, number of enabled delivery channels and most recent retained delivery. For a missing-data rule, progress is measured in elapsed probe intervals. A disabled channel or a failed delivery can leave a firing rule without a received notification.

## Alert rules and delivery

Configure a channel, queue a test and review its delivery status. A test sends to the configured destination. SMTP supports TLS and STARTTLS, with local plaintext limited to loopback. Email accepts up to ten recipients. Telegram uses a bot token, chat ID and optional topic. Teams accepts an endpoint for an Adaptive Card. Webhooks receive JSON and can use a bearer token. Private destinations also require the installation override listed above.

Configure default channels, then define rules for packet loss, median latency or missing intervals. A host-specific policy overrides inherited rules for that metric. Mute applies to an individual host and metric. Custom rules select channels explicitly. Loss and latency thresholds count consecutive samples. A value below threshold ends a firing episode. Missing-data rules count elapsed probe intervals since a known measurement. Use Worker diagnostics for queue depth and the age of the oldest pending delivery.

Templates support `$status`, `$target`, `$address`, `$rule`, `$metric`, `$value`, `$unit` and `$threshold`. Use `$$` for a literal dollar sign. Transient transport failures are retried after 30 and 60 seconds, up to three attempts total. If the process stops after a provider accepts a message but before its database update, delivery can repeat.

## Changing the RRD interval

Take a consistent backup using the [operations guide](../OPERATIONS.md). Apply or discard pending configuration first. In RRD rebuild, preview the new interval, affected files and additional storage. Schedule the inspected plan and restart the collector. The worker gates probing, measures capacity, archives originals, stages replacements and then activates the files. A queued job can be canceled before activation on restart. A restore preview selects an existing rebuild archive that matches the active interval, files and probe layout. Restoring that archive returns the affected files to their archived contents.

If recovery is displayed, keep the configuration, data volume and rebuild directory together. Inspect the job phase, file and error and check free space and ownership. Preserve the originals before attempting repair. Use the full-volume restore procedure for recovery into a separate project.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| Dashboard is still starting | Run `docker compose ps` and `docker compose logs --tail 100 smokeping dashboard`. The dashboard waits for collector configuration and the runtime timezone. |
| Login succeeds but the next page asks for sign-in | Check the external HTTPS origin, forwarded Host, and browser cookie scope. Use a single hostname for sign-in and navigation. |
| Host has no graph | Check preflight, pending activation, collector restart, probe reachability and elapsed probe intervals. Check the reported archive state. |
| Trace history is empty | Verify a configured traceable address, time since activation, and queue metrics. A manual trace can establish an initial observation. |
| No exchange or ASN label | Check enrichment egress and logs. PeeringDB and DB-IP data are cached. A local ASN database can be supplied at `/config/GeoLite2-ASN.mmdb`. |
| No alert arrives | Inspect effective policy for the host, channel enablement, test result, delivery attempts, egress and private-address settings. |
| Settings appear to reset after an upgrade | Check the Compose project name, mounted volumes, desired versus active values and startup errors before creating another installation. |
