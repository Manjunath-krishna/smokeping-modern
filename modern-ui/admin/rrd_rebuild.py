"""Stage archive replacements and recover interrupted changes before probing resumes."""

import fcntl
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import uuid
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

import settings
import targets
from auth import require_session

LIVE_STATES = {"queued", "running", "recovery"}
RRDTOOL = "/usr/bin/rrdtool"


def read_job(connection):
    row = connection.execute("SELECT job, state FROM rrd_rebuild WHERE id = 1").fetchone()
    return json.loads(row[0]) | {"state": row[1]} if row else None


def save_job(connection, job):
    connection.execute("""
        INSERT INTO rrd_rebuild (id, job, state) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET job = excluded.job, state = excluded.state
    """, (settings.encode(job), job["state"]))


def progress(job, **changes):
    job.update(changes)
    with closing(settings.connect()) as connection, connection:
        save_job(connection, job)


def status(connection):
    job = read_job(connection)
    if job:
        job.pop("digest", None)
        job.pop("planned_files", None)
    return {
        "supported": bool(settings.can_manage_timing()),
        "current_interval": settings.defaults()["ping_interval"],
        "job": job,
        "archives": [
            {"id": row[0], "old_interval": row[1], "new_interval": row[2],
             "path": str(job_directory({"id": row[0]}) / "original")}
            for row in connection.execute("SELECT id,old_interval,new_interval FROM rrd_archives ORDER BY rowid DESC")
            if (job_directory({"id": row[0]}) / "original" / "Database").is_file()
        ],
    }


def guard_plan(connection):
    settings.guard_rebuild(connection)
    if not settings.can_manage_timing():
        raise ValueError("This operation requires the standard local SmokePing data and Database configuration.")
    desired, active, _ = settings.read_settings(connection)
    target_changes = targets.row(connection)
    if (desired is not None and desired != active) or target_changes["pending"] is not None or target_changes["state"] in {"queued", "checking"}:
        raise ValueError("Apply or discard pending settings and target changes before changing RRDs.")


def record_archive(connection, job):
    connection.execute("""
        INSERT OR IGNORE INTO rrd_archives (id,old_interval,new_interval) VALUES (?,?,?)
    """, (job["id"], job["original_interval"], job["new_interval"]))


def preview(connection, data):
    guard_plan(connection)
    current = settings.timing_defaults()["ping_interval"]
    operation = data.get("operation", "rebuild")
    job = {"operation": operation, "original_interval": current, "digest": targets.digest()}
    if operation == "rebuild":
        job["new_interval"] = settings.number(data, "interval", 5, 86400)
    elif operation == "restore":
        archive = data.get("archive")
        if not isinstance(archive, str) or not re.fullmatch(r"[a-f0-9]{32}", archive):
            raise ValueError("Choose a completed rebuild archive.")
        row = connection.execute("SELECT old_interval,new_interval FROM rrd_archives WHERE id=?", (archive,)).fetchone()
        if not row:
            raise ValueError("This rebuild archive is unavailable.")
        if row[1] != current:
            raise ValueError("Choose an archive created by the rebuild that produced the current interval.")
        job.update(archive=archive, new_interval=row[0])
    else:
        raise ValueError("Choose a rebuild or restore.")
    if job["new_interval"] == current:
        raise ValueError("Choose a different ping interval.")
    with TemporaryDirectory() as scratch:
        working = Path(scratch)
        database, source, files = plan_files(job, working)
        original_bytes = settings.DATABASE.stat().st_size + sum((settings.DATA / file).stat().st_size for file in files)
        replacements = source / "rrd" if source else working / "templates"
        job["original_bytes"] = original_bytes
        job["additional_bytes"] = original_bytes + database.stat().st_size + sum(
            (replacements / file).stat().st_size for file in files)
    if targets.digest() != job["digest"]:
        raise ValueError("The configuration changed while building the preview. Try again.")
    job["planned_files"] = [str(file) for file in files]
    return job


def preview_token(plan):
    return hashlib.sha256(settings.encode(plan).encode()).hexdigest()


def schedule(connection, plan, token):
    if not isinstance(token, str) or token != preview_token(plan):
        raise ValueError("Preview the affected files again before scheduling.")
    save_job(connection, plan | {
        "id": uuid.uuid4().hex,
        "state": "queued",
        "phase": "Waiting for restart",
        "done": 0,
        "total": len(plan["planned_files"]),
    })


def prepare_gate():
    (settings.RUNTIME / "rrd-rebuild").unlink(missing_ok=True)
    with closing(settings.connect()) as connection, connection:
        job = read_job(connection)
        if job and job["state"] == "complete" and job.get("operation", "rebuild") == "rebuild":
            record_archive(connection, job)
    if job and job["state"] in LIVE_STATES:
        (settings.RUNTIME / "collector-ready").unlink(missing_ok=True)
        (settings.RUNTIME / "rrd-rebuild").touch()


def rrd(*args):
    reply = subprocess.run([RRDTOOL, *map(str, args)], capture_output=True, text=True, timeout=90)
    if reply.returncode:
        message = reply.stderr.strip().splitlines()
        raise ValueError(message[-1] if message else "RRDtool failed.")
    return reply.stdout


def step(path):
    match = re.search(r"^step = (\d+)$", rrd("info", path), re.M)
    if not match:
        raise ValueError(f"Cannot read the interval for {path.name}.")
    return int(match[1])


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def copy_file(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = destination.with_name("." + destination.name + ".copy")
    shutil.copy2(source, temporary)
    with temporary.open("rb") as file:
        os.fsync(file.fileno())
    os.replace(temporary, destination)
    sync_directory(destination.parent)


def job_directory(job):
    return settings.DATA / ".smokeping-rrd-rebuild" / job["id"]


def update_interval(connection, interval):
    desired, active, _ = settings.read_settings(connection)
    for field, value in (("desired", desired), ("active", active)):
        if value is not None:
            value["ping_interval"] = interval
            connection.execute(f"UPDATE settings SET {field} = ? WHERE id = 1", (settings.encode(value),))


def release_gate(interval):
    runtime = settings.runtime()
    if runtime:
        runtime["ping_interval"] = interval
        settings.atomic_write(settings.RUNTIME / "settings.json", settings.encode(runtime))
    # A rebuild can also be scheduled before first-run setup finishes.
    if not runtime.get("waiting"):
        (settings.RUNTIME / "collector-ready").touch()
    (settings.RUNTIME / "rrd-rebuild").unlink(missing_ok=True)


def safe_file(path):
    if not path.is_file() or path.resolve() != path.absolute():
        raise ValueError(f"Expected a regular local file at {path}.")
    return path


def read_manifest(root):
    try:
        manifest = json.loads(safe_file(root / "manifest.json").read_text())
        paths = manifest["files"]
        if not isinstance(paths, list) or any(
            not isinstance(path, str) or not re.fullmatch(r"(?:[\w~-]+/)*[\w~-]+\.rrd", path)
            for path in paths
        ) or len(paths) != len(set(paths)):
            raise ValueError
        return manifest
    except (KeyError, OSError, TypeError, ValueError) as error:
        raise ValueError("The archive manifest is missing or invalid.") from error


def restore(job, directory):
    archive = directory / "original"
    manifest = read_manifest(directory)
    progress(job, state="recovery", phase="Restoring the pre-operation archive", done=0, total=len(manifest["files"]))
    for index, relative in enumerate(manifest["files"], 1):
        copy_file(safe_file(archive / "rrd" / relative), settings.DATA / relative)
        progress(job, done=index, file=relative)
    copy_file(safe_file(archive / "Database"), settings.DATABASE)


def probe_configuration():
    digest = hashlib.sha256()
    for path in (settings.MASTER, *(settings.CONFIG / name for name in ("Targets", "Probes", "Slaves"))):
        if path.exists():
            digest.update(path.name.encode() + b"\0" + path.read_bytes() + b"\0")
    return digest.hexdigest()


def rrd_layout(path):
    return {line for line in rrd("info", path).splitlines() if re.match(
        r"^(step = |ds\[[^]]+\]\.(?:index|type|min|max|minimal_heartbeat) = |rra\[\d+\]\.(?:cf|rows|pdp_per_row|xff) = )",
        line,
    )}


def plan_files(job, working, check_cycle=False):
    if targets.digest() != job["digest"] or not settings.can_manage_timing():
        raise ValueError("The live configuration changed after this operation was prepared.")
    database = working / "Database"
    archived = None
    if job.get("operation") == "restore":
        source = job_directory({"id": job["archive"]})
        manifest = read_manifest(source)
        if (manifest.get("old_step"), manifest.get("new_step")) != (job["new_interval"], job["original_interval"]):
            raise ValueError("The archive intervals do not match the selected restore.")
        fingerprint = manifest.get("probe_configuration")
        if fingerprint and fingerprint != probe_configuration():
            raise ValueError("Target or probe definitions have changed since that rebuild.")
        archived = source / "original"
        original_database = safe_file(archived / "Database").read_text()
        current = settings.timing_defaults()
        # Restore only the intended timing change. Other Database edits require operator review.
        if settings.render_timing(original_database, current) != settings.DATABASE.read_text():
            raise ValueError("The Database configuration has changed since that rebuild.")
        database.write_text(original_database)
    else:
        timing = settings.timing_defaults() | {"ping_interval": job["new_interval"]}
        database.write_text(settings.render_timing(settings.DATABASE.read_text(), timing))
    master = working / "config"
    master.write_text(settings.master_with_database(database))

    if check_cycle:
        progress(job, phase="Checking the proposed ping cycle", done=0)
        probe_data = working / "probes"
        probe_data.mkdir()
        for check in targets.perl("probe", master, probe_data, timeout=300):
            required = math.ceil(check["seconds"] + 5)
            if required > check["interval"]:
                raise ValueError(f"{check['label']} needs at least {required}s including the five-second margin.")

    templates = working / "templates"
    templates.mkdir()
    targets.perl("rrd", master, templates, timeout=120)
    files = []
    for template in sorted(templates.rglob("*.rrd")):
        relative = template.relative_to(templates)
        live = settings.DATA / relative
        if live.exists() and step(safe_file(live)) != step(template):
            files.append(relative)
    if archived:
        if set(manifest["files"]) != {str(file) for file in files}:
            raise ValueError("The archive and current configuration affect different RRD files.")
        for relative in files:
            previous = safe_file(archived / "rrd" / relative)
            if rrd_layout(previous) != rrd_layout(templates / relative):
                raise ValueError(f"The archived data layout does not match the configured probe for {relative}.")
    return database, archived, files


def render(job, root, working):
    database, source, files = plan_files(job, working, check_cycle=True)
    if "planned_files" in job and job["planned_files"] != [str(file) for file in files]:
        raise ValueError("The affected RRD files changed after scheduling. Preview the operation again.")
    archive = root / "original"
    copy_file(settings.DATABASE, archive / "Database")
    progress(job, phase="Archiving and staging restore" if source else "Archiving and rebuilding", total=len(files), done=0)
    staged = working / "staged"
    for index, relative in enumerate(files, 1):
        progress(job, file=str(relative))
        archived = archive / "rrd" / relative
        copy_file(settings.DATA / relative, archived)
        replacement = staged / relative
        replacement.parent.mkdir(parents=True, exist_ok=True)
        template = working / "templates" / relative
        if source:
            copy_file(safe_file(source / "rrd" / relative), replacement)
        else:
            rrd("create", replacement, "--template", template, "--source", archived)
        if step(replacement) != step(template):
            raise ValueError(f"Unexpected interval after rebuilding {relative}.")
        with replacement.open("rb") as file:
            os.fsync(file.fileno())
        progress(job, done=index)
    if targets.digest() != job["digest"]:
        raise ValueError("The live configuration changed while replacements were being prepared.")
    manifest = root / "manifest.json"
    settings.atomic_write(manifest, settings.encode({
        "old_step": job["original_interval"], "new_step": job["new_interval"],
        "files": [str(relative) for relative in files],
        "probe_configuration": probe_configuration(),
    }))
    with manifest.open("rb") as file:
        os.fsync(file.fileno())
    sync_directory(root)
    return database, staged, files


def rebuild(job):
    root = job_directory(job)
    state = job["state"]
    phase = job["phase"]
    if state == "recovery" or phase == "Activating replacements":
        try:
            restore(job, root)
        except (OSError, ValueError) as error:
            progress(job, state="recovery", error=f"Originals could not be restored. {error}")
            return
        progress(job, state="failed", phase="Originals restored", error="An interrupted RRD operation was rolled back.")
        release_gate(job["original_interval"])
        return

    try:
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
        operation = job.get("operation", "rebuild")
        progress(job, state="running", phase=f"Starting {operation}", done=0, total=None)
        with TemporaryDirectory(dir=root) as scratch:
            database, staged, files = render(job, root, Path(scratch))
            progress(job, phase="Activating replacements", done=0, file=None)
            for index, relative in enumerate(files, 1):
                destination = settings.DATA / relative
                os.replace(staged / relative, destination)
                sync_directory(destination.parent)
                progress(job, done=index, file=str(relative))
            copy_file(database, settings.DATABASE)
            with closing(settings.connect()) as connection, connection:
                update_interval(connection, job["new_interval"])
                complete = job | {
                    "state": "complete", "phase": f"{operation.capitalize()} complete", "file": None,
                    "backup": str(root / "original"), "error": None,
                }
                save_job(connection, complete)
                if operation == "rebuild":
                    record_archive(connection, complete)
    except (OSError, ValueError, subprocess.SubprocessError, settings.sqlite3.Error) as error:
        if job["phase"] == "Activating replacements":
            try:
                restore(job, root)
            except (OSError, ValueError) as rollback_error:
                progress(job, state="recovery", error=f"{error} Rollback needs attention: {rollback_error}")
                return
        progress(job, state="failed", phase="RRD operation stopped", error=str(error), file=None)
        release_gate(job["original_interval"])
        return
    release_gate(job["new_interval"])


def run():
    if not (settings.RUNTIME / "rrd-rebuild").exists():
        return
    with (settings.STATE / "rrd-rebuild.lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with closing(settings.connect()) as connection:
            job = read_job(connection)
        if job and job["state"] in LIVE_STATES:
            rebuild(job)


def cgi_main():
    try:
        with closing(settings.connect()) as connection:
            if os.getenv("REQUEST_METHOD", "GET") == "GET":
                require_session()
                settings.respond("200 OK", status(connection))
                return
            if os.getenv("REQUEST_METHOD") != "POST":
                settings.respond("405 Method Not Allowed", {"error": "Unsupported request."})
                return
            data = settings.authorized_request()
            if not isinstance(data, dict):
                raise ValueError("Expected rebuild settings.")
            action = data.get("action")
            if action in ("preview", "schedule"):
                plan = preview(connection, data)
                if action == "preview":
                    settings.respond("200 OK", {
                        "operation": plan["operation"], "current_interval": plan["original_interval"],
                        "new_interval": plan["new_interval"], "files": plan["planned_files"],
                        "archive": str(settings.DATA / ".smokeping-rrd-rebuild" / "<operation-id>" / "original"),
                        "source": (str(job_directory({"id": plan["archive"]}) / "original") if plan.get("archive") else None),
                        "original_bytes": plan["original_bytes"], "additional_bytes": plan["additional_bytes"],
                        "token": preview_token(plan),
                    })
                    return
                with connection:
                    connection.execute("BEGIN IMMEDIATE")
                    guard_plan(connection)
                    if plan["digest"] != targets.digest():
                        raise ValueError("The configuration changed after the preview. Try again.")
                    schedule(connection, plan, data.get("token"))
            elif action == "cancel":
                with connection:
                    connection.execute("BEGIN IMMEDIATE")
                    job = read_job(connection)
                    if not job or job["state"] != "queued" or (settings.RUNTIME / "rrd-rebuild").exists():
                        raise ValueError("Only a queued operation can be canceled before restart.")
                    save_job(connection, job | {"state": "canceled", "phase": "Canceled"})
            else:
                raise ValueError("Choose a rebuild or restore action.")
            settings.respond("200 OK", status(connection))
    except settings.RequestError as error:
        settings.respond(error.status, {"error": str(error)})
    except ValueError as error:
        settings.respond("400 Bad Request", {"error": str(error)})
    except subprocess.SubprocessError:
        settings.respond("503 Service Unavailable", {"error": "Could not generate RRD templates in time."})
    except (OSError, settings.sqlite3.Error):
        settings.respond("503 Service Unavailable", {"error": "RRD rebuild is temporarily unavailable."})


if __name__ == "__main__":
    if sys.argv[1:] == ["prepare"]:
        prepare_gate()
    else:
        run()
