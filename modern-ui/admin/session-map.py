#!/usr/bin/python3
import sqlite3
import sys

sys.path.insert(0, "/usr/local/lib/smokeping-admin")
import auth
import settings

connection = None
for line in sys.stdin:
    role = None
    try:
        if connection is None:
            connection = settings.connect()
        role = auth.session_role(connection, line.rstrip("\n"))
    except sqlite3.Error:
        if connection is not None:
            connection.close()
        connection = None
    print(role or "NULL", flush=True)
