#!/usr/bin/env python3
"""Restore a stopped FilmGallery library backup into a new directory.

The backup must be an uncompressed tar created from the library root. No archive
member is extracted through tarfile.extract: paths and member types are checked
before each streamed write, and the final move never replaces an existing path.
"""
import argparse
import ctypes
from contextlib import closing
import hashlib
import os
import re
from pathlib import Path
import shutil
import sqlite3
import sys
import tarfile
import tempfile
from urllib.parse import quote

BLOCK = 512


def filesystem_path(value):
    """Use native long paths for Windows file operations, including UNC shares."""
    absolute = os.path.abspath(value)
    if os.name == 'nt' and not absolute.startswith('\\\\?\\'):
        if absolute.startswith('\\\\'):
            absolute = '\\\\?\\UNC\\' + absolute[2:]
        else:
            absolute = '\\\\?\\' + absolute
    return Path(absolute)


def safe_name(name):
    if not isinstance(name, str) or '\x00' in name or '\\' in name or name.startswith('/'):
        raise ValueError('Unsafe archive path')
    parts = name.split('/')
    while parts and parts[0] == '.':
        parts.pop(0)
    if any(part in ('', '.', '..') or ':' in part for part in parts):
        # tar commonly records a trailing slash on directory entries
        if parts and parts[-1] == '' and all(p not in ('', '.', '..') and ':' not in p for p in parts[:-1]):
            parts.pop()
        else:
            raise ValueError('Unsafe archive path: ' + name)
    if os.name == 'nt':
        for part in parts:
            stem = part.split('.')[0].upper()
            if part.endswith((' ', '.')) or stem in {'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(1, 10)), *(f'LPT{i}' for i in range(1, 10))} or any(c in part for c in '<>"|?*'):
                raise ValueError('Unsafe Windows archive path: ' + name)
    return '/'.join(parts)


def check_tar(archive, expected):
    size = os.fstat(archive.fileno()).st_size
    if size < 2 * BLOCK or size % BLOCK:
        raise ValueError('Truncated or invalid tar length')
    archive.seek(-2 * BLOCK, os.SEEK_END)
    if archive.read(2 * BLOCK) != bytes(2 * BLOCK):
        raise ValueError('Missing tar end markers')
    archive.seek(0)
    if expected:
        digest = hashlib.sha256()
        for chunk in iter(lambda: archive.read(1024 * 1024), b''):
            digest.update(chunk)
        if any(digest.hexdigest() != value.lower() for value in expected):
            raise ValueError('SHA256 does not match')
        archive.seek(0)


def rename_new(source, target):
    if os.name == 'nt':
        os.rename(source, target)  # Windows rename fails when destination exists.
        return
    if not sys.platform.startswith('linux'):
        raise OSError('Atomic no-replace restore requires Linux or Windows')
    libc = ctypes.CDLL(None, use_errno=True)
    try:
        renameat2 = libc.renameat2
    except AttributeError:
        raise OSError('renameat2 unavailable; refusing a non-atomic restore')
    renameat2.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    renameat2.restype = ctypes.c_int
    if renameat2(-100, os.fsencode(source), -100, os.fsencode(target), 1) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), str(target))


def extract(archive, root):
    known = {}
    dirs = []
    files = []
    with tarfile.open(fileobj=archive, mode='r|') as tar:
        for member in tar:
            name = safe_name(member.name)
            if not name:
                if not member.isdir():
                    raise ValueError('Invalid root member')
                dirs.append((root, member.mode & 0o777))
                continue
            key = name.casefold() if os.name == 'nt' else name
            if key in known:
                raise ValueError('Duplicate archive member: ' + name)
            if member.issym() or not (member.isdir() or member.isfile() or member.islnk()) or getattr(member, 'sparse', None):
                raise ValueError('Unsupported archive member: ' + name)
            dest = root.joinpath(*name.split('/'))
            dest.parent.mkdir(parents=True, exist_ok=True)
            if member.isdir():
                dest.mkdir(exist_ok=True)
                dirs.append((dest, member.mode & 0o777))
                known[key] = 'directory'
            elif member.isfile():
                source = tar.extractfile(member)
                if source is None:
                    raise ValueError('Missing archive data: ' + name)
                fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_BINARY', 0), 0o600)
                with os.fdopen(fd, 'wb') as output:
                    shutil.copyfileobj(source, output, 1024 * 1024)
                files.append((dest, member.mode & 0o777))
                known[key] = 'file'
            else:
                link = safe_name(member.linkname)
                link_key = link.casefold() if os.name == 'nt' else link
                if not link or known.get(link_key) != 'file':
                    raise ValueError('Unsafe or missing hard link target: ' + member.linkname)
                os.link(root.joinpath(*link.split('/')), dest)
                known[key] = 'file'
        end_offset = tar.offset
    # tarfile stops at the first end marker; reject appended hidden content.
    archive.seek(end_offset)
    trailing = 0
    for chunk in iter(lambda: archive.read(1024 * 1024), b''):
        trailing += len(chunk)
        if chunk.strip(b'\0'):
            raise ValueError('Nonzero data after tar end marker')
    if trailing < 2 * BLOCK:
        raise ValueError('Missing tar end markers')
    return dirs, files


def validate_library(root):
    database = root / 'film.db'
    if not database.is_file() or database.stat().st_size == 0 or not (root / 'uploads').is_dir():
        raise ValueError('Archive must contain film.db and uploads/')
    if os.name == 'nt':
        # Keep the native prefix inside the SQLite filename, not the URI authority.
        uri = 'file:' + quote(str(database), safe=':') + '?mode=ro'
        if len(str(database)) >= 248:
            uri += '&vfs=win32-longpath'
    else:
        uri = database.resolve().as_uri() + '?mode=ro'
    with closing(sqlite3.connect(uri, uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)]:
            raise ValueError('SQLite integrity_check failed')
        if db.execute('PRAGMA foreign_key_check').fetchone() is not None:
            raise ValueError('SQLite foreign_key_check failed')
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {'photos', 'rolls'}.issubset(tables):
            raise ValueError('SQLite database is not a FilmGallery library')


def expected_hashes(archive_path, expected):
    values = []
    if expected:
        if not re.fullmatch(r'[0-9a-fA-F]{64}', expected):
            raise ValueError('Expected SHA256 must be 64 hexadecimal digits')
        values.append(expected)
    sidecar = Path(str(archive_path) + '.sha256')
    if os.path.lexists(sidecar):
        with sidecar.open('rb') as sidecar_file:
            raw = sidecar_file.read(4097)
        if len(raw) > 4096:
            raise ValueError('Invalid SHA256 sidecar')
        try:
            text = raw.decode('utf-8')
        except UnicodeDecodeError as exc:
            raise ValueError('Invalid SHA256 sidecar') from exc
        match = re.fullmatch(r'([0-9a-fA-F]{64}) [ *]([^\r\n]+)(?:\r?\n)?', text)
        if not match or match.group(2) != archive_path.name:
            raise ValueError('SHA256 sidecar must contain the exact archive filename and one valid digest')
        values.append(match.group(1))
    return values


def restore(archive_path, target, expected=None):
    archive_path = filesystem_path(archive_path)
    target = filesystem_path(target)
    hashes = expected_hashes(archive_path, expected)
    if not hashes:
        print('Warning: no SHA256 provided or sidecar found; only archive structure and SQLite checks can be verified.', file=sys.stderr)
    if os.path.lexists(target):
        raise FileExistsError('Target already exists: ' + str(target))
    if not target.parent.is_dir():
        raise ValueError('Target parent must already exist')
    staging = Path(tempfile.mkdtemp(prefix='.' + target.name + '.restore-', dir=str(target.parent)))
    try:
        with archive_path.open('rb') as archive:
            check_tar(archive, hashes)
            dirs, files = extract(archive, staging)
        validate_library(staging)
        for file, mode in files:
            os.chmod(file, mode)
        for directory, mode in reversed(dirs):
            os.chmod(directory, mode)
        rename_new(staging, target)
        staging = None
    finally:
        if staging is not None:
            def recover(function, name, _exc):
                os.chmod(name, 0o700)
                function(name)
            shutil.rmtree(staging, onerror=recover)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', help='Uncompressed offline library .tar')
    parser.add_argument('target', help='New library directory; must not already exist')
    parser.add_argument('--sha256', help='Expected SHA256 of the complete tar')
    args = parser.parse_args()
    try:
        restore(args.archive, args.target, args.sha256)
    except (OSError, ValueError, sqlite3.Error, tarfile.TarError, EOFError) as exc:
        print('Restore failed: ' + str(exc), file=sys.stderr)
        return 1
    print('Restored library to ' + os.path.abspath(args.target))
    return 0


if __name__ == '__main__':
    sys.exit(main())
