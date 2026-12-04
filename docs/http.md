# Dashboard HTTP interface

Paths below are relative to `/smokeping/`. These are the interfaces used by the shipped browser client. Requests use the installation’s session cookie. Operator and viewer are shared roles. Authentication is enforced by Apache’s rewrite map and by handlers for privileged actions. Browser navigation to a protected page can redirect to sign-in. API callers should handle HTTP status and the JSON `error` field.

For admin JSON writes, send POST, `Content-Type: application/json` and `X-SmokePing-Admin: 1`. The maximum body size is 8192 bytes. The server checks the request host and the Origin header when present. Keep requests on the installation’s configured origin. Manual trace requests use their own header. Catalog GETs support ETags and private revalidation. Other authenticated responses use private or no-store caching.

## Sessions

| Request | Input | Result |
| --- | --- | --- |
| GET `admin/auth.cgi` | Optional cookie | `initialized`, `viewer_available`, `authenticated`, `role`. Public so the login form can choose its state. |
| POST `admin/auth.cgi` | `action: setup`, terminal-generated `setup_code`, new `password` | Creates the initial operator, consumes the code and sets an HttpOnly, SameSite=Strict session cookie scoped to `/smokeping/`. HTTPS adds Secure. |
| POST `admin/auth.cgi` | `action: login`, `password`, optional `role` (default operator) | Starts the selected role’s session. Failed attempts can trigger a temporary wait. |
| POST `admin/auth.cgi` | `action: logout` | Revokes the supplied session and expires the cookie. |
| POST `admin/auth.cgi` | `action: change-password` or `set-viewer-password`, current operator `password`, `new_password`, `confirm_password` | Rotates the relevant credential and revokes its sessions. Operator access required. |

## Measurements, monitoring and routes

| GET endpoint | Query | Response |
| --- | --- | --- |
| `js/target-index.json` | None | Searchable native targets with display labels, addresses, graph sources, periods and archive IDs. |
| `admin/targets.cgi?active=1` | Exactly `active=1` | Active groups, hosts and version. Accessible to viewers. A matching `If-None-Match` can return 304. |
| `monitor.cgi` | `target=<id>` | Collection state, step, latest measurement time, latest loss, latency and timezone. |
| `monitor.cgi` | `overview=1` or `overview=targets`, optional `group=<id>` | Host states and trends. The full overview adds incidents and related route changes. The targets view omits incident computation. |
| `monitor.cgi` | `ranking=loss` | Loss ranking over the last 10800 seconds with sample coverage. |
| `monitor.cgi` | `diagnostics=1` | Operator-only storage usage, trace-worker metrics, retention and delivery queue status. |
| `measurements.cgi` | None | Active graph timezone. |
| `measurements.cgi` | `start`, `end`, and either `validate=1` or `target=<id>`. Optional `series=1`, `metric=median\|max\|stddev` | Resolved range, timezone and request timestamp. A measured target adds latency and loss summaries and optional series. An aggregate returns `members`. Missing targets or files can return `unavailable: true`. |
| `trace-history.cgi` | `target=<id>`, optional exclusive `before=<check-id>`, `view=periods` or `change=<check-id>` | Checks or periods in newest-first order, optional comparison, enrichment and queue status. Use `next` as the next page’s `before`. History pages contain up to 50 checks, period pages up to 20 periods. |

For an immediate trace, POST to `trace-history.cgi?target=<id>` with `X-SmokePing-Trace: request` and an operator session. A 202 response acknowledges the queue. Poll history for the completed check. A repeat request for an already queued target is coalesced.

For graphs, times accept Unix seconds, local ISO date/time, explicit UTC offset, `now`, or `now-<count><unit>` where unit is s, m, h, d or w. End must follow start. Latency is in milliseconds and loss in percent. In `series`, a point is `[bucketIndex, latencyMs, lossPercent]`. Bucket zero starts at `origin`, and each bucket covers `step` seconds. Gaps and nulls indicate missing observations. Ordinary graph responses cap the series at 600 buckets.

Example read requests from an already authenticated same-origin page:

```js
const base = "/smokeping/";
const catalog = await fetch(base + "admin/targets.cgi?active=1");
if (!catalog.ok) throw new Error("Catalog request failed: " + catalog.status);
const { hosts } = await catalog.json();
const host = hosts.find(entry => entry.address);
if (host) {
    const range = new URLSearchParams({
        target: host.id, start: "now-3h", end: "now", series: "1",
    });
    const response = await fetch(base + "measurements.cgi?" + range);
    if (!response.ok) throw new Error("Measurement request failed: " + response.status);
    console.log(await response.json());
}
```

### Investigation data

Single-archive measurement summaries can include `first_loss` and `first_clear`, expressed as Unix timestamps at archive interval boundaries. A null or absent value means that observation was unavailable. Add `events=1` to include `route_events`, with each entry containing an observation time `at` and a description `label`. This uses the latest 2000 recorded routed checks within the window and returns at most eight changes. A trace database failure sets `route_history_unavailable` and preserves the RRD results.

Operators can read `admin/alerts.cgi?explain=<target-id>` for effective rules by metric. Each decision includes its policy mode and rules, current snapshot value, threshold, consecutive sample requirement and recorded streak, firing state, last evaluation sample, enabled channel count and latest retained delivery result. This endpoint uses the existing operator session. Peer comparisons use separate measurement requests with identical absolute bounds.

## Operator configuration

| Endpoint | Reads | POST operations |
| --- | --- | --- |
| `admin/settings.cgi` | Desired and active values, pending state, timing lock, timezones, sign-in origin and last apply error | Submit `timezone`, `ping_interval`, `ping_count`, `trace_interval`, `retention`, optional `asn` and `peeringdb_key`. Blank key retains the old value unless `clear_peeringdb_key` is true. Use `action: save-origin` and `origin` to update the sign-in domain separately. |
| `admin/targets.cgi` | Editable inventory, group membership, monitored hosts, pending state and preflight results. Use `progress=1` for the compact progress response. | Host actions `create`, `edit` and `delete` queue a preflight (202). Create/edit take `name`, `address`, `groups`, optional `ipv6`. Edit/delete require `id`. `discard` removes staged changes. For group operations send `kind: group`, action, name and parent as appropriate. For membership send `kind: reference`, `action: link\|unlink`, `host` and `group`. |
| `admin/alerts.cgi` | Channels, rules, latest 50 deliveries, defaults and templates. Add `host=<id>` for effective policy. Responses mask stored secrets. | `save-channel`, `test-channel`, `delete-channel`, `save-defaults`, `save-rule`, `delete-rule`. Test and delete take an `id`. Saving an existing channel or rule uses its `id`. |
| `admin/rrd-rebuild.cgi` | Current interval, support status, job progress and available archives | `preview` takes `operation: rebuild` with integer `interval` or `operation: restore` with `archive`. `schedule` repeats the preview inputs with the returned `token`. `cancel` applies to a queued job before restart. |

**Channel fields.** Supply `kind`, `name`, `enabled`, and optionally `subject` and `body`. For email supply `server`, `port`, `security` (tls/starttls/local), `sender`, comma-separated `recipients`, and credentials if required. For Telegram supply `bot_token`, `chat_id` and optional integer `thread_id`. Teams and webhook take `endpoint` and optional `bearer`. Blank secret fields retain stored values on edit. Use `clear_bearer` to remove a bearer token.

**Rule fields.** Supply `name`, `metric` (loss/latency/missing), `target` (empty for global), `enabled`, `transport_mode` (default/custom/mute), and the relevant `threshold`, `consecutive` and `channels`. Missing data uses 2–20 elapsed intervals. Loss and latency use 1–20 consecutive samples. Default transports are updated with `save-defaults` and a list of numeric channel IDs.

**Status handling.** A 400 indicates invalid input or an operation that cannot be applied in the current state. A 401 requires sign-in, 403 indicates an access or origin check, 404 can indicate an unknown target, 405 an unsupported method, 409 an already initialized account, 415 an unsupported media type, and 429 a temporary limit. A 503 means a dependency or local state is temporarily unavailable. After a 202, inspect worker progress before assuming a change is active.
