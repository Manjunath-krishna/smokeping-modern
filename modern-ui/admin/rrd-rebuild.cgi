#!/usr/bin/python3
import sys

sys.path.insert(0, "/usr/local/lib/smokeping-admin")
from rrd_rebuild import cgi_main

cgi_main()
