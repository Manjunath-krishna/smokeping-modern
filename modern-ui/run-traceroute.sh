#!/usr/bin/with-contenv sh
while [ ! -e /run/smokeping-admin/collector-ready ]; do
    sleep 1
done
exec s6-setuidgid abc /usr/bin/python3 /usr/local/lib/smokeping-trace/history.py
