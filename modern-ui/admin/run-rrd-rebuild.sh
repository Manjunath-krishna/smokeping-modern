#!/usr/bin/with-contenv sh
s6-setuidgid abc /usr/bin/python3 /usr/local/lib/smokeping-admin/rrd_rebuild.py
exec sleep infinity
