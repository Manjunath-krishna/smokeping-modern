#!/usr/bin/python3
import sys

sys.path.insert(0, "/usr/local/lib/smokeping-admin")
sys.path.insert(0, "/usr/local/lib/smokeping-trace")
from settings import cgi_main

cgi_main()
