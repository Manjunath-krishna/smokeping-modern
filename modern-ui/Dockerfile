FROM lscr.io/linuxserver/smokeping:2.9.0-r0-ls192@sha256:6d558c921bb622b4522e5e8aadde452efe3c764acf756208c3a25adc9f2ad369

RUN apk add --no-cache py3-maxminddb python3 tzdata \
    && mv /etc/s6-overlay/s6-rc.d/svc-smokeping/run /usr/local/bin/smokeping-upstream-run
COPY --chmod=0755 admin/collector-run.sh /etc/s6-overlay/s6-rc.d/svc-smokeping/run
COPY admin/ /usr/local/lib/smokeping-admin/
COPY trace/ /usr/local/lib/smokeping-trace/
COPY modern-screen.css navigation.js charts.js investigations.js dashboard.js export-targets.pl favicon.png /defaults/
COPY --chmod=0755 admin/install.sh /custom-cont-init.d/25-modern-admin
COPY --chmod=0755 install-theme.sh /custom-cont-init.d/30-modern-theme
COPY --chmod=0755 run-traceroute.sh /custom-services.d/traceroute
COPY --chmod=0755 admin/run-alerts.sh /custom-services.d/alerts
COPY --chmod=0755 admin/run-rrd-rebuild.sh /custom-services.d/rrd-rebuild
COPY --chmod=0755 admin/run-targets.sh /custom-services.d/target-preflight
