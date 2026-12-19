"""Exercise NAS library persistence using an already-built local image and Docker Compose v2."""

import argparse
import base64
from contextlib import closing
import hashlib
import http.client
import json
import os
from pathlib import Path
import secrets
import sqlite3
import subprocess
import tempfile
import time
from urllib.parse import quote
import uuid


COMPOSE = Path(__file__).resolve().parents[1] / "docker-compose.yml"
MOUNT = "/srv/filmgallery"
PHOTO_PATHS = ("original_rel_path", "positive_rel_path", "thumb_rel_path")
LUT_NAME = "synthetic-identity.cube"
LUT = (b'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n'
       b'0 0 1\n1 0 1\n0 1 1\n1 1 1\n')
JPEG = base64.b64decode(
    "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYW"
    "ICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgo"
    "KCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAgAEADASIA"
    "AhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQ"
    "EBAQAAAAAAAAAAAAAAAAAAAAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCZ"
    "gLlKgAAAAAAAAAAAAAP/2Q=="
)


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def jpeg_sample(mib):
    if not mib:
        return JPEG
    remaining = mib * 1024 * 1024 - len(JPEG)
    parts = [JPEG[:2]]
    while remaining:
        size = min(65_537, remaining)
        if 0 < remaining - size < 4:
            size -= 4
        parts.extend([b"\xff\xef", (size - 2).to_bytes(2, "big"), bytes(size - 4)])
        remaining -= size
    return b"".join(parts + [JPEG[2:]])


def digest(data):
    return hashlib.sha256(data).hexdigest()


class Api:
    def __init__(self, port):
        self.port = port
        self.token = None

    def request(self, method, path, data=None, content_type="application/json", status=200):
        headers = {"Content-Type": content_type}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        body = json.dumps(data).encode() if isinstance(data, dict) else data
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=180)) as conn:
            conn.request(method, path, body, headers)
            response = conn.getresponse()
            payload = response.read()
            check(response.status == status, f"{method} {path}: expected {status}, got {response.status}")
            return payload

    def get_json(self, path):
        return json.loads(self.request("GET", path))

    def login(self, credentials):
        self.token = json.loads(self.request("POST", "/api/auth/login", credentials))["token"]

    def upload(self, path, field, name, mime, data):
        boundary = uuid.uuid4().hex
        prefix = (f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; '
                  f'filename="{name}"\r\nContent-Type: {mime}\r\n\r\n').encode()
        body = prefix + data + f"\r\n--{boundary}--\r\n".encode()
        return json.loads(self.request("POST", path, body, "multipart/form-data; boundary=" + boundary))

    def import_samples(self, sizes):
        items, expected = [], {}
        for size in sizes:
            data = jpeg_sample(size)
            name = f"synthetic-{size}.jpg"
            expected[name] = digest(data)
            result = self.upload("/api/digital/import/preview", "files", name, "image/jpeg", data)
            check(len(result["items"]) == 1 and result["items"][0]["hash"] == expected[name],
                  f"Preview hash mismatch for {name}")
            items.extend(result["items"])
        job = json.loads(self.request("POST", "/api/digital/import/execute", {"items": items}, status=202))
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            progress = self.get_json(f"/api/digital/import/{job['jobId']}/progress")
            if progress["status"] in ("pending", "running"):
                time.sleep(0.5)
                continue
            check(progress["status"] == "completed" and progress["failed"] == 0
                  and progress["result"]["imported"] == len(items), f"Import failed: {progress['status']}")
            return progress["result"]["sessionId"], expected
        raise RuntimeError("Timed out waiting for the import")

    def snapshot(self, session, expected):
        discover = self.get_json("/api/discover")
        check(discover["mode"] == "nas" and discover["capabilities"].get("jpegImport") is True,
              "NAS JPEG import capability missing")
        check(self.request("GET", "/api/luts/" + LUT_NAME) == LUT, "Stored LUT changed")
        health = self.get_json("/api/health/database")
        check(health["storage"]["databasePath"] == MOUNT + "/film.db"
              and health["storage"]["uploadsDir"] == MOUNT + "/uploads", "Incorrect live storage paths")
        photos = self.get_json(f"/api/digital-sessions/{session}/photos")
        check(len(photos) == len(expected), "Unexpected live photo count")
        result = {}
        for photo in photos:
            name = photo["original_filename"]
            assets = {}
            for column in PHOTO_PATHS:
                rel = photo[column]
                check(rel.startswith("digital/") and ".." not in rel.split("/"), "Invalid photo path")
                data = self.request("GET", "/uploads/" + quote(rel))
                check(data.startswith(b"\xff\xd8"), f"Invalid JPEG: {column}")
                assets[column] = (rel, digest(data))
            check(assets["original_rel_path"][1] == photo["content_hash"] == expected[name],
                  f"Original changed for {name}")
            result[photo["id"]] = (name, assets)
        return result


def offline_check(library, snapshot):
    with closing(sqlite3.connect((library / "film.db").as_uri() + "?mode=ro", uri=True)) as db:
        check(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "SQLite integrity check failed")
        check(not db.execute("PRAGMA foreign_key_check").fetchall(), "SQLite foreign key violations")
        rows = db.execute("SELECT id, original_filename, original_rel_path, positive_rel_path, "
                          "thumb_rel_path FROM photos WHERE deleted_at IS NULL").fetchall()
    check(len(rows) == len(snapshot), "Incorrect offline photo count")
    for photo_id, name, *paths in rows:
        expected_name, assets = snapshot[photo_id]
        check(name == expected_name, "Offline filename mismatch")
        for column, rel in zip(PHOTO_PATHS, paths):
            expected_rel, expected_hash = assets[column]
            check(rel == expected_rel, "Offline database reference mismatch")
            check(digest((library / "uploads" / rel).read_bytes()) == expected_hash,
                  f"Offline file hash mismatch: {rel}")
    check((library / "auth-account.json").is_file(), "Missing account file in host library")
    check((library / "luts" / LUT_NAME).read_bytes() == LUT, "Offline LUT differs")


def seed_batch(library):
    """Seed a disposable roll while the server is stopped, with distinct source hashes."""
    source = library / "uploads" / "digital" / "batch-seed"
    source.mkdir(parents=True)
    source.chmod(0o755)
    exports = library / "exports" / "batch-recovery"
    exports.mkdir(parents=True)
    exports.chmod(0o777)
    sentinel = b"existing user file must not be overwritten"
    (exports / "batch-0000.jpg").write_bytes(sentinel)
    expected = {}
    with closing(sqlite3.connect(library / "film.db")) as db:
        db.execute("PRAGMA foreign_keys = ON")
        roll_id = db.execute("INSERT INTO rolls DEFAULT VALUES").lastrowid
        for i in range(1000):
            name = f"batch-{i:04d}.jpg"
            data = JPEG + f"\nseed-{i:04d}".encode()
            (source / name).write_bytes(data)
            rel = f"digital/batch-seed/{name}"
            db.execute("INSERT INTO photos (roll_id, filename, original_rel_path) VALUES (?, ?, ?)",
                       (roll_id, name, rel))
            output_name = "batch-0000 (1).jpg" if i == 0 else name
            expected[output_name] = digest(data)
        db.commit()
    return roll_id, exports, sentinel, expected


def verify_batch_files(exports, sentinel, expected):
    files = {p.name for p in exports.iterdir()}
    check(files == set(expected) | {"batch-0000.jpg"},
          f"Export names, temporary files or duplicates differ: {sorted(files ^ (set(expected) | {'batch-0000.jpg'}))[:20]}")
    check((exports / "batch-0000.jpg").read_bytes() == sentinel, "Existing file was overwritten")
    for name, expected_hash in expected.items():
        check(digest((exports / name).read_bytes()) == expected_hash, f"Export hash differs: {name}")


def run_test(root, args):
    project = "fgtest" + uuid.uuid4().hex
    library = root / "library"
    library.mkdir()
    library.chmod(0o777)
    env_file = root / "empty.env"
    env_file.touch()
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("COMPOSE_")}
    env.update(IMAGE_VERSION=args.image_version, FILMGALLERY_LIBRARY_PATH=library.as_posix(),
               PORT="0", TZ="UTC")
    def compose_cmd(name):
        return ["docker", "compose", "--project-name", name, "--project-directory", str(root),
                "--env-file", str(env_file), "-f", str(COMPOSE)]

    def compose(*command, stdin=None, timeout=180):
        return subprocess.run([*compose_cmd(project), *command], cwd=root, env=env, text=True, input=stdin,
                              stdout=subprocess.PIPE, check=True, timeout=timeout).stdout.strip()

    config = json.loads(compose("config", "--format", "json"))
    check(config["name"] == project and set(config["services"]) == {"filmgallery"}, "Unexpected project")
    svc = config["services"]["filmgallery"]
    mounts = svc["volumes"]
    check(len(mounts) == 1 and mounts[0]["type"] == "bind" and mounts[0]["target"] == MOUNT
          and Path(mounts[0]["source"]).resolve() == library.resolve(), "Unexpected volume")
    ports = svc["ports"]
    check(len(ports) == 1 and ports[0]["host_ip"] == "127.0.0.1"
          and ports[0]["target"] == 4000 and str(ports[0].get("published", 0)) == "0", "Unexpected port")
    check(not svc.get("container_name") and svc["image"] == "filmgallery/server:" + args.image_version,
          "Image or container name mismatch")
    if args.config_only:
        print("PASS: production Compose resolves to an isolated test bind and ephemeral loopback port.")
        return

    def probe_second_project(locked):
        command = compose_cmd(project + "second")
        try:
            probe = subprocess.run([*command, "run", "--no-deps", "--rm", "-T", "filmgallery", "true"],
                                   cwd=root, env=env, timeout=60)
            check(probe.returncode == (1 if locked else 0),
                  f"Second project lock check failed (locked={locked}, exit={probe.returncode})")
        finally:
            subprocess.run([*command, "down"], cwd=root, env=env, check=True, timeout=60)

    def start():
        compose("up", "-d", "--wait", "--wait-timeout", "120", "--no-build", "--pull", "never")
        host, port = compose("port", "filmgallery", "4000").rsplit(":", 1)
        check(host == "127.0.0.1" and int(port) > 0, "Unexpected live port")
        return compose("ps", "-q", "filmgallery"), Api(int(port))

    def remove_project(*, seed_offline=False):
        try:
            if os.name == "posix" and os.getuid() not in (0, 1001) and compose("ps", "-q", "filmgallery"):
                grant_cleanup = ("const fs=require('fs'),p=require('path'); function visit(dir) { "
                                 "for(const e of fs.readdirSync(dir,{withFileTypes:true})) if(e.isDirectory()) "
                                 "{const child=p.join(dir,e.name);fs.chmodSync(child,0o777);visit(child);} } "
                                 "visit(process.env.DATA_ROOT);")
                if seed_offline:
                    grant_cleanup += "fs.chmodSync(p.join(process.env.DATA_ROOT, 'film.db'), 0o666);"
                compose("exec", "-T", "filmgallery", "node", "-e", grant_cleanup)
        finally:
            compose("down")

    credentials = {"username": "test-owner", "password": secrets.token_urlsafe(32)}
    missing = subprocess.run(["docker", "run", "--rm", "--pull", "never", "--network", "none",
                              "--name", project + "-unmounted", svc["image"], "true"],
                             cwd=root, env=env, capture_output=True, text=True, timeout=60)
    check(missing.returncode == 1 and "Mount your NAS library" in missing.stderr,
          f"Image did not reject a missing library mount (exit={missing.returncode})")
    try:
        first, api = start()
        probe_second_project(locked=True)
        check(not api.get_json("/api/auth/status")["configured"], "Expected an empty test library")
        api.request("POST", "/api/auth/setup", credentials, status=404)
        api.request("POST", "/api/shutdown", status=401)
        compose("exec", "-T", "filmgallery", "node", "/app/server/scripts/setup-account.js", stdin=json.dumps(credentials))
        api.login(credentials)
        lut_upload = api.upload("/api/luts/upload", "lut", LUT_NAME, "application/octet-stream", LUT)
        check(lut_upload["filename"] == LUT_NAME, "Unexpected LUT upload result")
        session, expected = api.import_samples(args.sizes_mib)
        snapshot = api.snapshot(session, expected)
        remove_project(seed_offline=True)
        offline_check(library, snapshot)
        probe_second_project(locked=False)
        roll_id, exports, sentinel, batch_expected = seed_batch(library)
        second, api = start()
        check(first and second and first != second, "Expected a different container ID")
        check(api.get_json("/api/auth/status")["configured"], "Existing account was lost")
        api.login(credentials)
        check(api.snapshot(session, expected) == snapshot, "Reinstalled library differs")
        job = json.loads(api.request("POST", "/api/batch-download", {
            "rollId": roll_id, "scope": "all", "type": "original",
            "outputDir": MOUNT + "/exports/batch-recovery", "exclusive": False,
            "exif": {"enabled": False}, "namingPattern": "{filename}",
        }))
        job_id = job["jobId"]
        check(job["totalPhotos"] == 1000 and job["availablePhotos"] == 1000,
              "Seeded batch did not contain 1000 available photos")
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            progress = api.get_json(f"/api/batch-download/{job_id}/progress")
            check(progress["status"] == "processing", f"Batch completed or failed before interruption: {progress}")
            if 0 < progress["completed"] < 1000:
                break
            time.sleep(0.01)
        else:
            raise RuntimeError("Timed out waiting for batch download to start")
        compose("kill", "-s", "SIGKILL", "filmgallery")
        # Confirm that SIGKILL actually interrupted a persisted active job, even
        # if the worker advanced after the last progress response.
        with closing(sqlite3.connect((library / "film.db").as_uri() + "?mode=ro", uri=True)) as db:
            base = db.execute("SELECT data FROM batch_jobs WHERE kind = ? AND id = ?",
                              ("download", job_id)).fetchone()
            check(base is not None, "Interrupted job was not persisted")
            persisted = json.loads(base[0])
            for (event_data,) in db.execute("SELECT data FROM batch_job_events WHERE kind = ? AND id = ? ORDER BY seq",
                                            ("download", job_id)):
                event = json.loads(event_data)
                persisted.update(event.get("snapshot", event.get("metadata", {})))
            check(persisted["status"] == "processing" and 0 < persisted["completed"] < 1000,
                  f"Job was not interrupted while processing: {persisted['status']} {persisted['completed']}")
            interrupted = persisted["completed"]
        compose("rm", "-f", "filmgallery")
        third, api = start()
        check(third and third != second, "Expected a new container after SIGKILL")
        api.login(credentials)
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            progress = api.get_json(f"/api/batch-download/{job_id}/progress")
            check(progress["jobId"] == job_id, "Recovered job ID changed")
            if progress["status"] == "processing":
                time.sleep(0.1)
                continue
            check(progress["status"] == "completed" and progress["completed"] == 1000
                  and progress["failed"] == 0 and progress["skipped"] == 0,
                  f"Recovered batch failed: {progress}")
            break
        else:
            raise RuntimeError("Timed out waiting for recovered batch")
        verify_batch_files(exports, sentinel, batch_expected)
        print(f"PASS: 1000-photo batch recovered job {job_id} after SIGKILL at {interrupted} completed; "
              "all names and hashes match, existing file retained and no temporary files remain.")
        print(f"PASS: mount and single-writer guards, new container, original login, LUT, JPEG capability, "
              f"{len(snapshot)} photo rows and all original/display/thumbnail hashes.")
    finally:
        remove_project()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image-version", required=True, help="Local filmgallery/server image tag")
    parser.add_argument("--sizes-mib", type=int, nargs="+", default=[20, 40],
                        help="Distinct JPEG sizes, 0 for tiny (default: 20 40 MiB)")
    parser.add_argument("--config-only", action="store_true", help="Validate isolation without a Docker engine")
    args = parser.parse_args()
    if any(not 0 <= size <= 40 for size in args.sizes_mib) or len(set(args.sizes_mib)) != len(args.sizes_mib):
        parser.error("JPEG sizes must be distinct integers from 0 to 40")
    with tempfile.TemporaryDirectory(prefix="filmgallery-reinstall-") as temp:
        run_test(Path(temp).resolve(), args)
