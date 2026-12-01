#!/usr/bin/with-contenv sh
set -eu
while [ ! -e /run/smokeping-admin/collector-ready ]; do
    sleep 1
done
TZ=$(cat /run/smokeping-admin/timezone)
export TZ
exec /bin/bash /usr/local/bin/smokeping-upstream-run
