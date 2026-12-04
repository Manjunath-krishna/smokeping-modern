"""Maintain cached exchange and ASN data and annotate observed hop addresses."""

import gzip
import ipaddress
import json
import os
import sqlite3
import sys
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

CACHE = Path("/data/.network-enrichment")
OVERRIDE = Path("/config/GeoLite2-ASN.mmdb")
SETTINGS = Path("/config/.smokeping-admin/settings.sqlite3")
PEERINGDB = "https://www.peeringdb.com/api/"
DBIP = "https://download.db-ip.com/free/"
DAILY = 86400
PUBLIC_AGENT = "SmokePing Modern network enrichment/1.0"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def configured_network():
    try:
        with closing(sqlite3.connect(SETTINGS.as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
            row = db.execute("SELECT active FROM settings WHERE id=1").fetchone()
        return json.loads(row[0]) if row and row[0] else {}
    except (OSError, sqlite3.Error, ValueError):
        return {}


def download(url, key=""):
    headers = {"User-Agent": PUBLIC_AGENT, "Accept": "application/json" if url.startswith(PEERINGDB) else "*/*"}
    if key and url.startswith(PEERINGDB):
        headers["Authorization"] = f"Api-Key {key}"
    return build_opener(NoRedirect()).open(Request(url, headers=headers), timeout=15)


def pdb_rows(endpoint, fields, key, **filters):
    limit = 1000
    for offset in range(0, 30000, limit):
        query = urlencode({"fields": fields, "limit": limit, "skip": offset, **filters})
        with download(f"{PEERINGDB}{endpoint}?{query}", key) as response:
            raw = response.read(4 * 1024 * 1024 + 1)
        if len(raw) > 4 * 1024 * 1024:
            raise ValueError("PeeringDB response exceeds the expected size")
        data = json.loads(raw).get("data")
        if not isinstance(data, list):
            raise ValueError("Invalid PeeringDB response")
        yield from (row for row in data if row.get("status", "ok") == "ok")
        if len(data) < limit:
            return
    raise ValueError("PeeringDB response exceeded the pagination limit")


def load_json(path):
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_json(path, data):
    with NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            json.dump(data, output, separators=(",", ":"))
            output.flush()
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


def refresh_exchanges(config):
    path = CACHE / "exchanges.json"
    previous = load_json(path)
    asn = config.get("asn")
    key = config.get("peeringdb_key", "")
    if (previous.get("local_asn") == asn and previous.get("authenticated") == bool(key)
            and time.time() - previous.get("updated", 0) < DAILY):
        return
    exchanges = {row["id"]: row["name"] for row in pdb_rows("ix", "id,name,status", key)}
    lans = {row["id"]: row["ix_id"] for row in pdb_rows("ixlan", "id,ix_id,status", key)}
    prefixes = []
    for row in pdb_rows("ixpfx", "prefix,ixlan_id,status", key):
        try:
            network = ipaddress.ip_network(row["prefix"])
        except ValueError:
            continue
        id = lans.get(row["ixlan_id"])
        if id in exchanges:
            prefixes.append({"prefix": str(network), "id": id, "name": exchanges[id]})
    if not prefixes:
        raise ValueError("No exchange prefixes received")
    # A bad key or failed refresh must leave the last successful index intact.
    local_name = ""
    local_interfaces = {}
    if asn:
        networks = list(pdb_rows("net", "asn,name,status", key, asn=asn))
        local_name = next((row["name"] for row in networks if row.get("asn") == asn), "")
        for row in pdb_rows("netixlan", "asn,ixlan_id,ipaddr4,ipaddr6,status", key, asn=asn):
            id = lans.get(row["ixlan_id"])
            if row.get("asn") != asn or id not in exchanges:
                continue
            for field in ("ipaddr4", "ipaddr6"):
                if address := row.get(field):
                    local_interfaces[str(ipaddress.ip_address(address))] = {"id": id, "name": exchanges[id]}
    write_json(path, {"prefixes": prefixes, "updated": int(time.time()), "authenticated": bool(key),
                      "local_asn": asn, "local_name": local_name, "local_interfaces": local_interfaces})


def refresh_asn():
    if OVERRIDE.is_file():
        return
    import maxminddb

    meta = CACHE / "asn.json"
    path = CACHE / "dbip-asn-lite.mmdb"
    cached = load_json(meta)
    today = datetime.now(timezone.utc).date()
    first = today.replace(day=1)
    months = [first.strftime("%Y-%m"), (first - timedelta(days=1)).strftime("%Y-%m")]
    if path.is_file() and (cached.get("month") == months[0] or time.time() - cached.get("updated", 0) < DAILY):
        return

    for month in months:
        url = f"{DBIP}dbip-asn-lite-{month}.mmdb.gz"
        with NamedTemporaryFile(dir=CACHE, delete=False) as output:
            temporary = Path(output.name)
            try:
                with download(url) as response, gzip.GzipFile(fileobj=response) as source:
                    count = 0
                    while chunk := source.read(1024 * 1024):
                        count += len(chunk)
                        if count > 128 * 1024 * 1024:
                            raise ValueError("ASN database exceeds the expected size")
                        output.write(chunk)
                output.flush()
                with maxminddb.open_database(str(temporary)) as db:
                    if not db.metadata().database_type.lower().startswith("dbip-asn-lite"):
                        raise ValueError("Unexpected ASN database type")
                os.replace(temporary, path)
                write_json(meta, {"month": month, "updated": int(time.time())})
                return
            except maxminddb.InvalidDatabaseError as error:
                raise ValueError("Invalid ASN database") from error
            except HTTPError as error:
                if error.code != 404:
                    raise
            finally:
                temporary.unlink(missing_ok=True)


def exchange_members_path(id):
    return CACHE / f"ix-members-{id}.json"


def refresh_members(id, key):
    members = {}
    fields = "asn,ipaddr4,ipaddr6,ix_id,status"
    for row in pdb_rows("netixlan", fields, key, ix=id):
        number = row.get("asn")
        if not isinstance(number, int) or number < 1:
            continue
        for field in ("ipaddr4", "ipaddr6"):
            if value := row.get(field):
                try:
                    address = str(ipaddress.ip_address(value))
                except ValueError:
                    continue
                members[address] = {"asn": number}
    numbers = sorted({member["asn"] for member in members.values()})
    names = {}
    for offset in range(0, len(numbers), 100):
        group = ",".join(str(number) for number in numbers[offset:offset + 100])
        try:
            names.update({
                row["asn"]: row["name"] for row in pdb_rows("net", "asn,name,status", key, asn__in=group)
            })
        except (OSError, ValueError, KeyError):
            # The exact interface ASN is still usable if the display name cannot be loaded.
            break
    for member in members.values():
        if name := names.get(member["asn"]):
            member["name"] = name
    write_json(exchange_members_path(id), {"updated": int(time.time()), "members": members})


def refresh_observed_memberships(observed_hops, key):
    prefixes = load_json(CACHE / "exchanges.json").get("prefixes", [])
    if not prefixes:
        return
    index = exchange_index(prefixes)
    seen_hops = set()
    seen_ixs = set()
    refreshed = 0
    now = time.time()
    for hop in observed_hops():
        if not hop or hop in seen_hops:
            continue
        seen_hops.add(hop)
        try:
            address = ipaddress.ip_address(hop.split("%", 1)[0])
        except ValueError:
            continue
        if not address.is_global or not (entry := exchange_for(address, index)):
            continue
        id = entry["id"]
        if id in seen_ixs:
            continue
        seen_ixs.add(id)
        cached = exchange_members_path(id)
        if cached.is_file() and now - cached.stat().st_mtime < DAILY:
            continue
        refresh_members(id, key)
        refreshed += 1
        if refreshed >= 8:
            return


def maintain(observed_hops):
    CACHE.mkdir(mode=0o700, exist_ok=True)
    next_assets = 0
    retry_members = 0
    while True:
        now = time.monotonic()
        config = configured_network()
        tasks = []
        if now >= next_assets:
            tasks.extend((("PeeringDB", lambda: refresh_exchanges(config)), ("DB-IP", refresh_asn)))
            next_assets = now + 900
        if now >= retry_members:
            tasks.append(("PeeringDB exchange memberships",
                          lambda: refresh_observed_memberships(observed_hops, config.get("peeringdb_key", ""))))
        for source, refresh in tasks:
            try:
                refresh()
            except (OSError, ValueError, KeyError, TypeError, EOFError, ImportError, sqlite3.Error):
                print(f"{source} enrichment refresh failed. Keeping any cached data.", file=sys.stderr)
                if source == "PeeringDB exchange memberships":
                    retry_members = time.monotonic() + 900
        time.sleep(60)


def exchange_index(entries):
    by_version = {4: {}, 6: {}}
    for entry in entries:
        prefix = ipaddress.ip_network(entry["prefix"])
        by_version[prefix.version].setdefault(prefix.prefixlen, {})[int(prefix.network_address)] = entry
    return {version: sorted(buckets.items(), reverse=True) for version, buckets in by_version.items()}


def exchange_for(address, index):
    for length, networks in index[address.version]:
        shift = address.max_prefixlen - length
        if result := networks.get(int(address) >> shift << shift):
            return result
    return None


def open_asn():
    try:
        import maxminddb
    except ImportError:
        return None, None
    for path, source in ((OVERRIDE, "GeoLite2 ASN"), (CACHE / "dbip-asn-lite.mmdb", "DB-IP")):
        try:
            db = maxminddb.open_database(str(path))
            if "asn" in db.metadata().database_type.lower():
                return db, source
            db.close()
        except (OSError, ValueError, maxminddb.InvalidDatabaseError):
            continue
    return None, None


def lookup(hops, local_asn=None):
    cache = load_json(CACHE / "exchanges.json")
    index = exchange_index(cache.get("prefixes", []))
    local_interfaces = cache.get("local_interfaces", {}) if local_asn and cache.get("local_asn") == local_asn else {}
    reader, source = open_asn()
    networks, network_sources, exchanges, own = {}, {}, {}, []
    members_by_exchange = {}
    try:
        for hop in set(hops) - {None}:
            address = ipaddress.ip_address(hop.split("%", 1)[0])
            if not address.is_global:
                networks[hop] = "Private or local network"
                continue
            entry = exchange_for(address, index)
            if entry:
                exchanges[hop] = entry
            interface = local_interfaces.get(str(address))
            if interface and not entry:
                exchanges[hop] = interface
            member = None
            if entry:
                id = entry["id"]
                if id not in members_by_exchange:
                    members_by_exchange[id] = load_json(exchange_members_path(id)).get("members", {})
                member = members_by_exchange[id].get(str(address))
            if not member and interface:
                member = {"asn": local_asn, "name": cache.get("local_name")}
            record = (reader.get(str(address)) or {}) if reader else {}
            number = member["asn"] if member else record.get("autonomous_system_number")
            if number:
                organization = member.get("name") if member else record.get("autonomous_system_organization")
                if not organization and number == record.get("autonomous_system_number"):
                    organization = record.get("autonomous_system_organization")
                if organization and member:
                    organization = organization.removesuffix(f" AS{number}")
                networks[hop] = f"{organization} (AS{number})" if organization else f"AS{number}"
                network_sources[hop] = "PeeringDB interface" if member else source
                if number == local_asn and (member or not entry):
                    own.append(hop)
    finally:
        if reader:
            reader.close()
    return {"networks": networks, "network_sources": network_sources, "exchanges": exchanges, "own_network": own,
            "asn_source": source, "peeringdb_updated": cache.get("updated")}
