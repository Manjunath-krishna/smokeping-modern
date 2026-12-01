#!/usr/bin/with-contenv sh
exec s6-setuidgid abc /usr/bin/python3 /usr/local/lib/smokeping-admin/targets.py
