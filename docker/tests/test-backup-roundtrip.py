"""Exercise the stopped-library backup and isolated restore flow against Docker."""

import argparse
from contextlib import closing
import hashlib
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlencode
import uuid


DOCKER = Path(__file__).resolve().parents[1]
MOUNT = "/srv/filmgallery"
PERSISTENCE_TEST = DOCKER / "tests" / "test-library-persistence.py"
spec = importlib.util.spec_from_file_location("library_persistence", PERSISTENCE_TEST)
library_persistence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(library_persistence)
Api = library_persistence.Api
check = library_persistence.check
digest = library_persistence.digest
jpeg_sample = library_persistence.jpeg_sample
offline_check = library_persistence.offline_check


def run(command, *, cwd, env, timeout=180, input_text=None, check_result=True):
    result = subprocess.run(command, cwd=cwd, env=env, text=True, input=input_text,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    if check_result and result.returncode:
        raise RuntimeError(f"Command failed ({result.returncode}): {' '.join(map(str, command))}\n"
                           f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}")
    return result


def copy_project_files(project):
    project.mkdir(parents=True)
    for name in ("docker-compose.yml", "deploy.ps1", "deploy.sh", "restore-library.py"):
        shutil.copy2(DOCKER / name, project / name)
    check(not (project / ".env").exists(), "Temporary project must not create or copy a .env file")


def project_env(project_name, library, image_version):
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith("COMPOSE_")}
    env.update({
        "COMPOSE_PROJECT_NAME": project_name,
        "IMAGE_VERSION": image_version,
        "FILMGALLERY_LIBRARY_PATH": library.as_posix(),
        "PORT": "0",
        "TZ": "UTC",
    })
    return env


def compose_command(project, env, *args, override=None):
    command = ["docker", "compose", "--project-name", env["COMPOSE_PROJECT_NAME"],
               "--project-directory", str(project), "-f", str(project / "docker-compose.yml")]
    if override:
        command.extend(["-f", str(override)])
    return [*command, *args]


def compose(project, env, *args, override=None, timeout=180, input_text=None, check_result=True):
    return run(compose_command(project, env, *args, override=override), cwd=project, env=env,
               timeout=timeout, input_text=input_text, check_result=check_result).stdout.strip()


def create_export_dir(library, name):
    directory = library / "exports" / name
    directory.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
        directory.chmod(0o777)
    return directory


def start(project, env, override=None):
    compose(project, env, "up", "-d", "--wait", "--wait-timeout", "180",
            "--no-build", "--pull", "never", override=override, timeout=240)
    published = compose(project, env, "port", "filmgallery", "4000", override=override)
    host, port = published.rsplit(":", 1)
    check(host == "127.0.0.1" and int(port) > 0, f"Unexpected published port: {published}")
    container = compose(project, env, "ps", "-q", "filmgallery", override=override)
    check(bool(container), "Compose did not start the FilmGallery service")
    return container, Api(int(port))


def stop_and_remove(project, env, override=None):
    compose(project, env, "down", override=override, timeout=120)


def backup_with_deploy_script(project, backup_dir, env):
    if os.name == "nt":
        shell = shutil.which("powershell") or shutil.which("pwsh")
        check(shell is not None, "PowerShell is required to exercise deploy.ps1 on Windows")
        command = [shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                   str(project / "deploy.ps1"), "backup", str(backup_dir)]
    else:
        shell = shutil.which("bash")
        check(shell is not None, "bash is required to exercise deploy.sh on POSIX")
        command = [shell, str(project / "deploy.sh"), "backup", str(backup_dir)]
    result = run(command, cwd=project, env=env, timeout=240)
    candidates = [Path(line.strip()) for line in result.stdout.splitlines() if line.strip().endswith(".tar")]
    check(candidates, f"Deployment backup command did not report a .tar path:\n{result.stdout}")
    archive = candidates[-1]
    if not archive.is_absolute():
        archive = (project / archive).resolve()
    check(archive.parent.resolve() == backup_dir.resolve() and archive.is_file(),
          f"Backup was not created in the isolated backup directory: {archive}")
    return archive


def sha256_sidecar(archive):
    sidecar = Path(str(archive) + ".sha256")
    check(sidecar.is_file(), "Deployment did not create a SHA256 sidecar")
    fields = sidecar.read_text(encoding="ascii").strip().split()
    check(len(fields) == 2 and fields[1] == archive.name, "Unexpected SHA256 sidecar format")
    actual = digest(archive.read_bytes())
    check(fields[0].lower() == actual, "Backup SHA256 sidecar does not match the archive")
    return sidecar, actual


def stopped_library_state(image, container, env):
    script = r"""
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const root = '/srv/filmgallery';
const out = {};
function visit(dir, prefix = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const stat = fs.lstatSync(full);
    const mode = stat.mode & 0o777;
    if (stat.isSymbolicLink()) out[rel] = ['link', fs.readlinkSync(full), mode];
    else if (stat.isDirectory()) { out[rel] = ['directory', mode]; visit(full, rel); }
    else if (stat.isFile()) out[rel] = ['file', crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'), mode];
    else out[rel] = ['other', mode];
  }
}
visit(root);
process.stdout.write(JSON.stringify(out));
"""
    command = ["docker", "run", "--rm", "--network", "none", "--user", "1001",
               "--volumes-from", container + ":ro", "--entrypoint", "node", image, "-e", script]
    output = run(command, cwd=Path.cwd(), env=env, timeout=120).stdout.strip()
    return json.loads(output)


def grant_source_cleanup_access(image, container, env):
    script = r"""
const fs = require('fs');
const path = require('path');
const root = '/srv/filmgallery';
function visit(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      if (stat.uid === process.getuid()) fs.chmodSync(full, (stat.mode & 0o777) | 0o777);
      visit(full);
    }
  }
}
visit(root);
"""
    command = ["docker", "run", "--rm", "--network", "none", "--user", "1001",
               "--volumes-from", container + ":rw", "--entrypoint", "node", image, "-e", script]
    run(command, cwd=Path.cwd(), env=env, timeout=120)


def path_check_script(path, exists, content=None):
    expected = json.dumps(content)
    return ("const fs=require('fs'),p=" + json.dumps(path) + "; "
            "if(fs.existsSync(p)!==" + ("true" if exists else "false") + ") process.exit(3); "
            + ("if(fs.readFileSync(p,'utf8')!==" + expected + ") process.exit(4);" if content is not None else ""))


def assert_stopped_container_path(image, container, env, path, exists):
    script = path_check_script(path, exists)
    command = ["docker", "run", "--rm", "--network", "none", "--user", "1001",
               "--volumes-from", container + ":ro", "--entrypoint", "node", image, "-e", script]
    run(command, cwd=Path.cwd(), env=env, timeout=120)


def assert_container_path(project, env, override, path, exists, content=None):
    script = path_check_script(path, exists, content)
    compose(project, env, "exec", "-T", "filmgallery", "node", "-e", script, override=override)


def restore_command(project, archive, target, expected_hash, *, check_result=True):
    command = [sys.executable, str(project / "restore-library.py"), str(archive), str(target),
               "--sha256", expected_hash]
    return run(command, cwd=project, env=os.environ.copy(), timeout=240, check_result=check_result)


def assert_bad_restore(project, archive, target, expected_hash):
    result = restore_command(project, archive, target, expected_hash, check_result=False)
    check(result.returncode != 0, f"Corrupt backup unexpectedly restored to {target}")
    check(not target.exists(), f"Failed restore left a target directory: {target}")
    check(not list(target.parent.glob(f".{target.name}.restore-*")), "Failed restore left staging files")


def export_photo(api, library, photo_id, expected_hash, export_dir, name):
    data = api.request("GET", f"/api/batch-download/single/{photo_id}?type=original&exif=false")
    check(data.startswith(b"\xff\xd8") and digest(data) == expected_hash,
          "Single-photo download returned unexpected JPEG bytes")
    filename = name + ".jpg"
    remote_directory = MOUNT + "/" + export_dir.relative_to(library).as_posix()
    query = urlencode({"directory": remote_directory, "filename": filename,
                       "id": "roundtrip-" + uuid.uuid4().hex})
    result = json.loads(api.request("POST", "/api/export-storage?" + query, data,
                                    content_type="image/jpeg"))
    check(result.get("ok") is True, "export-storage rejected the JPEG")
    remote_path = PurePosixPath(result["filePath"])
    mount = PurePosixPath(MOUNT)
    try:
        relative_path = remote_path.relative_to(mount)
    except ValueError as error:
        raise RuntimeError("export-storage returned a path outside the library") from error
    actual_path = library.joinpath(*relative_path.parts)
    check(actual_path.is_file() and digest(actual_path.read_bytes()) == expected_hash,
          f"Export output did not match the imported JPEG: {actual_path}")
    return actual_path


def setup_account(project, env, api, credentials):
    check(not api.get_json("/api/auth/status")["configured"], "Expected an unconfigured test library")
    api.request("POST", "/api/auth/setup", credentials, status=404)
    compose(project, env, "exec", "-T", "filmgallery", "node",
            "/app/server/scripts/setup-account.js", input_text=json.dumps(credentials))
    api.login(credentials)
    check(api.token, "Login did not return an authentication token")


def run_test(work_parent, image_version):
    run_id = uuid.uuid4().hex
    root = Path(tempfile.mkdtemp(prefix="filmgallery-backup-roundtrip-", dir=work_parent)).resolve()
    source_project = root / "source-project"
    restored_project = root / "restored-project"
    source_library = root / "source-library"
    restored_library = root / "restored-library"
    backup_dir = root / "backups"
    source_name = "fgbackup" + run_id[:20]
    restored_name = "fgrestore" + run_id[:20]
    source_env = project_env(source_name, source_library, image_version)
    restored_env = project_env(restored_name, restored_library, image_version)
    for project in (source_project, restored_project):
        copy_project_files(project)
    source_library.mkdir()
    backup_dir.mkdir()
    if os.name == "posix":
        source_library.chmod(0o777)
    initial_exports = create_export_dir(source_library, "backup-roundtrip")
    restored_override = None
    restored_uid = 1001
    if sys.platform.startswith("linux") and os.getuid() != 1001:
        restored_uid = os.getuid()
        restored_gid = os.getgid()
        restored_override = restored_project / "restore-owner.override.yml"
        restored_override.write_text(
            "services:\n  filmgallery:\n    user: \"%d:%d\"\n" % (restored_uid, restored_gid),
            encoding="utf-8")
    valid_backup_digest = None
    valid_sidecar_bytes = None
    source_state = None
    source_snapshot = None
    source_container = None
    initial_export_hash = None
    try:
        source_container, api = start(source_project, source_env)
        actual_uid = compose(source_project, source_env, "exec", "-T", "filmgallery", "id", "-u")
        check(actual_uid == "1001", f"Source service UID changed: expected 1001, got {actual_uid}")
        credentials = {"username": "roundtrip-owner", "password": secrets.token_urlsafe(32)}
        setup_account(source_project, source_env, api, credentials)
        lut_result = api.upload("/api/luts/upload", "lut", library_persistence.LUT_NAME,
                                "application/octet-stream", library_persistence.LUT)
        check(lut_result["filename"] == library_persistence.LUT_NAME, "Unexpected LUT upload result")
        session, expected = api.import_samples([1])
        source_snapshot = api.snapshot(session, expected)
        imported_photo = api.get_json(f"/api/digital-sessions/{session}/photos")[0]
        initial_export = export_photo(api, source_library, imported_photo["id"],
                                      expected[imported_photo["original_filename"]],
                                      initial_exports, "before-backup")
        initial_export_hash = digest(initial_export.read_bytes())

        compose(source_project, source_env, "stop", "filmgallery")
        backup = backup_with_deploy_script(source_project, backup_dir, source_env)
        sidecar, valid_backup_digest = sha256_sidecar(backup)
        valid_sidecar_bytes = sidecar.read_bytes()
        source_state = stopped_library_state("filmgallery/server:" + image_version,
                                             source_container, source_env)
        check(not (restored_library.exists()), "Restore destination must not exist before restore")
        check(source_library.resolve() != restored_library.resolve(),
              "Source and restore must use different host library paths")

        raw = backup.read_bytes()
        check(len(raw) > 2048, "Backup archive is unexpectedly small")
        truncated = backup_dir / "truncated-copy.tar"
        truncated.write_bytes(raw[:-512])
        tampered = backup_dir / "one-byte-changed-copy.tar"
        changed = bytearray(raw)
        offset = len(changed) // 2
        changed[offset] ^= 1
        tampered.write_bytes(changed)
        for label, invalid in (("truncated", truncated), ("tampered", tampered)):
            target = root / ("failed-restore-" + label)
            assert_bad_restore(restored_project, invalid, target, valid_backup_digest)
            check(stopped_library_state("filmgallery/server:" + image_version,
                                        source_container, source_env) == source_state,
                  f"Failed {label} restore changed the source library")
            check(digest(backup.read_bytes()) == valid_backup_digest and sidecar.read_bytes() == valid_sidecar_bytes,
                  f"Failed {label} restore changed the valid backup")
        restore_command(restored_project, backup, restored_library, valid_backup_digest)
        check(digest(backup.read_bytes()) == valid_backup_digest and sidecar.read_bytes() == valid_sidecar_bytes,
              "Successful restore changed the backup")
        offline_check(restored_library, source_snapshot)
        restored_initial_export = restored_library / initial_export.relative_to(source_library)
        check(restored_initial_export.is_file() and digest(restored_initial_export.read_bytes()) == initial_export_hash,
              "Export created before backup did not survive restore")
        check(stopped_library_state("filmgallery/server:" + image_version, source_container,
                                    source_env) == source_state,
              "Successful restore changed the source library")
        sentinel_name = ".fg-roundtrip-mount-" + uuid.uuid4().hex
        sentinel_content = uuid.uuid4().hex
        sentinel_path = restored_library / sentinel_name
        sentinel_path.write_text(sentinel_content, encoding="ascii")
        assert_stopped_container_path("filmgallery/server:" + image_version, source_container,
                                      source_env, MOUNT + "/" + sentinel_name, False)
        post_restore_exports = create_export_dir(restored_library, "after-restore")

        _, api = start(restored_project, restored_env, override=restored_override)
        actual_uid = compose(restored_project, restored_env, "exec", "-T", "filmgallery", "id", "-u",
                             override=restored_override)
        check(actual_uid == str(restored_uid),
              f"Restore test service UID {actual_uid} does not match restored file owner {restored_uid}")
        assert_container_path(restored_project, restored_env, restored_override,
                              MOUNT + "/" + sentinel_name, True, sentinel_content)
        sentinel_path.unlink()
        check(api.get_json("/api/auth/status")["configured"], "Restored account was lost")
        api.login(credentials)
        check(api.snapshot(session, expected) == source_snapshot, "Restored library differs from the source")
        check(api.request("GET", "/api/luts/" + library_persistence.LUT_NAME) == library_persistence.LUT,
              "Restored LUT differs")
        new_session, new_expected = api.import_samples([0])
        new_snapshot = api.snapshot(new_session, new_expected)
        new_photo = api.get_json(f"/api/digital-sessions/{new_session}/photos")[0]
        exported = export_photo(api, restored_library, new_photo["id"],
                                new_expected[new_photo["original_filename"]],
                                post_restore_exports, "after-restore-import")
        with exported.open("rb") as image:
            check(image.read(3) == b"\xff\xd8\xff", "Post-restore export is not a JPEG")
        check(len(new_snapshot) == 1, "Unexpected post-restore import result")
        database_uri = (restored_library / "film.db").resolve().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(database_uri, uri=True)) as database:
            check(database.execute("PRAGMA integrity_check").fetchall() == [("ok",)],
                  "Restored SQLite integrity check failed after the new import")
            check(not database.execute("PRAGMA foreign_key_check").fetchall(),
                  "Restored SQLite foreign-key check failed after the new import")
        print("PASS: actual deployment backup, SHA256 verification, independent restore, account/LUT/photo/SQLite checks.")
        print("PASS: truncated and one-byte-corrupted archives failed atomically; source and valid backup stayed unchanged.")
        print(f"PASS: imported and exported a new JPEG after restore: {exported}")
        print(f"PASS: source ran as UID 1001; restored test service matched restore owner UID {restored_uid}.")
    finally:
        try:
            if restored_project.exists():
                stop_and_remove(restored_project, restored_env, override=restored_override)
        finally:
            try:
                if source_project.exists():
                    remaining = compose(source_project, source_env, "ps", "-aq", "filmgallery")
                    if remaining:
                        compose(source_project, source_env, "stop", "filmgallery")
                        if os.name == "posix" and os.getuid() not in (0, 1001):
                            cleanup_container = source_container or remaining.splitlines()[0]
                            grant_source_cleanup_access("filmgallery/server:" + image_version,
                                                        cleanup_container, source_env)
                    stop_and_remove(source_project, source_env)
            finally:
                if root.exists():
                    shutil.rmtree(root)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image-version", required=True, help="Locally available filmgallery/server image tag")
    parser.add_argument("--work-parent", help="Existing temporary directory for the isolated test project")
    options = parser.parse_args()
    parent = Path(options.work_parent).resolve() if options.work_parent else None
    if parent is not None and not parent.is_dir():
        parser.error("--work-parent must be an existing directory")
    run_test(parent, options.image_version)
