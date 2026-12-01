#!/usr/bin/python3
import os
from urllib.parse import urlencode

target = os.getenv("REDIRECT_SMOKEPING_RETURN") or os.getenv("SMOKEPING_RETURN") or "/smokeping/"
location = "/smokeping/admin/login.html?" + urlencode({"return": target})
if os.getenv("QUERY_STRING") == "root=1":
    import sys
    sys.path.insert(0, "/usr/local/lib/smokeping-admin")
    from auth import configured_origin

    location = configured_origin() + "/smokeping/"
print(f"Status: 302 Found\r\nLocation: {location}\r\nContent-Type: text/plain\r\n\r\nSign in to SmokePing.")
