# Code audit and verification

**Scope.** Reviewed the project-owned collector and dashboard code, CGI handlers, native SmokePing adapters, role images, Compose files, static demo, release scripts and operator instructions. The starting revision was `59306b6`. Changes were applied in the local working tree. The native SmokePing engine, RRDtool and upstream container are external dependencies.

## Findings and changes

| Finding | Change and evidence |
| --- | --- |
| On Windows, Git checked out the Linux entrypoints with CRLF. A Linux container can then interpret a carriage return as part of a shebang. | Added LF checkout rules for the build context and kept images binary. Both role images built and started from this Windows checkout through WSL2. |
| Clearing the saved sign-in domain left an empty file that failed origin validation. An invalid environment-supplied port could pass startup validation. | Unified parsing for configured HTTPS origins, including the default port, IPv6 literals and domain validation. Tested clearing the origin, matching the proxy host and rejecting a bad port. |
| A failed RRD metadata read could be cached for the lifetime of the file’s modification marker. | Retry failed reads while continuing to reuse successful samples. The regression test recovers on the same unchanged archive and verifies that subsequent reads hit the cache. |
| A manual trace could be enqueued before the history cursor was validated. Finishing an older check could also delete a later request for that target. | Validate before mutating the queue and only consume requests whose timestamp is at or before the check’s start. Covered invalid input and a request arriving in a later second. Scheduler timestamps have one-second precision. |
| After a gap of wholly unobserved checks, route periods could attribute a change to the first returning observation using stale evidence. | Reset the comparison baseline during the gap. Tests distinguish interrupted observations from partial replies and cover pagination and changes of destination. |
| The admin JSON reader rejected a media-type parameter and could accept a complete JSON value from a truncated body. | Parse the media type independently and verify the declared byte count before decoding. Tests cover charset, truncated data and unsupported content types. |
| Startup target-index publication copied bytes into the live path. A concurrent reader could observe the copy in progress. | Set permissions on the staged file and rename it into place on the runtime volume. The candidate check exercises catalog availability and revalidation. |
| Plotting, route comparisons and provider transport code were embedded in much larger modules. Four admin pages duplicated response parsing. | Extracted view-scoped charts, historical route queries and notification transports. Centralized admin JSON response handling, simplified asset installation and documented worker entrypoints. The browser test exercised the installed assets and a populated chart. |
| Candidate verification concentrated on bootstrap and operator sign-in. | Extended the verifier to configure and sign in a viewer, read monitoring data and confirm denial of diagnostics, settings, alerts and target writes. |

## Verification record

| Check | Result |
| --- | --- |
| Local regression suites | 16 tests passed on Windows and Ubuntu, including route periods, origins, request parsing, trace queue behavior, sample recovery, outbound address policy and delivery retries. |
| Source checks | Checked 27 Python/CGI files with Pyflakes and Python compilation, 11 JavaScript files with Node, and eight shell scripts with shell syntax checking. Both Perl scripts compiled against the SmokePing libraries in the built base image. |
| Packaging | Root Compose configuration validated with the example environment. Base, collector and dashboard images built on Linux AMD64 under WSL2. |
| Candidate installation | Fresh volumes, bootstrap code replacement, operator and viewer access, catalog caching and sign-out passed. |
| Upgrade and disaster recovery | Upgraded the two published beta images pinned in the README to the local candidate. Verified a historical RRD sample, a saved trace, settings and a disabled channel after upgrade, restore into fresh volumes and rollback. |
| Interval migration | Changed a live fixture from 15-second to 30-second RRD intervals through the operator API, restored the archived 15-second layout and checked the original historical loss value. |
| Desktop browser | Signed in with headless Chrome, rendered a populated target chart, and loaded Hosts, Alerts, RRD rebuild and General. No uncaught page errors were reported during these visits. |
| Synthetic demo | HTTP allowlist, denied writes, static files, private internal network, container privileges and loopback ingress passed the demo verifier. |

The container tests used disposable project names, generated accounts and a loopback target. The fixtures removed their containers, networks and volumes. Docker Engine and the built and pulled images remain available in Ubuntu for repeat runs. The [development guide](development.md) and [release plan](../RELEASE.md) contain the commands.

## Coverage limits

Notification retry and address-policy tests used local fixtures. Delivery through external SMTP, Telegram, Teams and webhook accounts still requires designated test recipients. Physical-device accessibility, large production inventories, extended worker uptime, public reverse-proxy behavior and architectures other than AMD64 were outside this run. The source review and integration checks do not constitute a third-party dependency vulnerability scan.
