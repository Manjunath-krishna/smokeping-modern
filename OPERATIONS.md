# Running the split installation

The collector owns probing and workers. The dashboard serves the UI and also writes operator configuration. Both use the same config, data and generated runtime volumes. Use the same Compose project name across upgrades.

## Access and outbound connections

Keep the backend bound to loopback. Terminate HTTPS at your reverse proxy, forward requests for `/smokeping/` to the backend, preserve the original Host header and set your external HTTPS origin in Admin settings or via `SMOKEPING_PUBLIC_ORIGIN`. Use a separate hostname for a publicly hosted synthetic demo. The production catalog, incident history and traced IPs belong behind sign-in.

An installation has a shared operator role and an optional shared viewer password. Rotate a role's password to revoke its existing sessions. To recover operator access run `docker compose exec --user abc smokeping python3 /usr/local/lib/smokeping-admin/auth.py reset-password`.

Probes contact the targets you configure. Optional enrichment uses PeeringDB data for IX prefixes and interface membership and DB-IP for ASN data. The service can query exchange membership and a configured local ASN. Notification workers contact configured providers when enabled. Private notification destinations require an explicit operator override.

## Upgrade and recover

Pin both role images by digest when installing a published candidate. Record the old Compose file, environment settings and both image references before changing versions. Keep backups private because they contain account state and notification credentials.

Stop both writers and take a consistent backup from the installation directory. Run each command only after the previous one succeeds.

```sh
umask 077
docker compose stop dashboard smokeping
docker compose run --rm --no-deps -T --entrypoint tar smokeping -C / -czf - config data > smokeping-backup.tar.gz
tar -tzf smokeping-backup.tar.gz >/dev/null
docker compose up -d
```

To restore, choose a **new project name with empty volumes**. Use an unused local port for the rehearsal. Runtime snapshots are regenerated. Retain the original project until verification finishes.

```sh
export SMOKEPING_PORT=18080
docker compose -p smokeping-restore run --rm --no-deps -T --entrypoint tar smokeping -C / -xzf - < smokeping-backup.tar.gz
docker compose -p smokeping-restore up -d
```

Sign in, check a known historical sample and saved trace, inspect settings and disable external notification channels or isolate egress when rehearsing a backup with real destinations. For rollback, use the pre-upgrade archive, previous role images and another fresh project. Quiesce the current installation before returning the restored installation to its production port.

For a dashboard-only release build or pull the new dashboard image, update its reference and run `docker compose up -d --no-deps --wait dashboard`. A collector image change requires a separate planned restart.

## Release checks

The candidate publishing workflow is manually dispatched. It builds AMD64 images with source revision, SBOM and provenance, then verifies an anonymous pull by digest. Configure public package visibility in the project-owned registry. Publish only digests which pass verification. The synthetic demo has a separate isolation verifier under `modern-ui/release/`.

Before recommending wider use, have independent operators install the candidate and restore a backup, verify each advertised external notification provider with a designated test recipient, and exercise phone and screen-reader navigation. Record results against the exact release digest.
