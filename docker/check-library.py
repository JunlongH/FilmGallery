#!/usr/bin/env python3
"""Audit FilmGallery's SQLite relationships and seven photo asset references."""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import sqlite3
import stat
import sys


IMAGES = ('original_rel_path', 'full_rel_path', 'negative_rel_path', 'positive_rel_path')
THUMBS = ('thumb_rel_path', 'negative_thumb_rel_path', 'positive_thumb_rel_path')
ASSETS = IMAGES + THUMBS
RELATIONS = {
    'photos': {'roll_id': 'rolls', 'session_id': 'digital_sessions', 'location_id': 'locations',
               'camera_equip_id': 'equip_cameras', 'lens_equip_id': 'equip_lenses',
               'flash_equip_id': 'equip_flashes', 'scanner_equip_id': 'equip_scanners'},
    'rolls': {'filmId': 'films', 'film_item_id': 'film_items', 'camera_equip_id': 'equip_cameras',
              'lens_equip_id': 'equip_lenses', 'flash_equip_id': 'equip_flashes',
              'scanner_equip_id': 'equip_scanners', 'film_back_equip_id': 'equip_film_backs'},
    'film_items': {'film_id': 'films', 'roll_id': 'rolls', 'camera_equip_id': 'equip_cameras'},
    'albums': {'parent_id': 'albums', 'cover_photo_id': 'photos'},
    'album_photos': {'album_id': 'albums', 'photo_id': 'photos'},
    'photo_tags': {'photo_id': 'photos', 'tag_id': 'tags'},
    'roll_locations': {'roll_id': 'rolls', 'location_id': 'locations'},
}


def sql_name(name):
    return '"' + name.replace('"', '""') + '"'


def columns(db, table):
    return {row['name'] for row in db.execute('PRAGMA table_info(' + sql_name(table) + ')')}


def relationships(db, tables):
    failures = []
    declared = set()
    for table in tables:
        for key in db.execute('PRAGMA foreign_key_list(' + sql_name(table) + ')'):
            declared.add((table, key['from'], key['table']))
    for table, rowid, parent, fkid in db.execute('PRAGMA foreign_key_check'):
        fields = [k['from'] for k in db.execute('PRAGMA foreign_key_list(' + sql_name(table) + ')') if k['id'] == fkid]
        values = db.execute('SELECT ' + ','.join(map(sql_name, fields)) + ' FROM ' +
                            sql_name(table) + ' WHERE rowid=?', (rowid,)).fetchone() if rowid is not None else None
        failures.append(dict(table=table, rowid=rowid, parent=parent, fkid=fkid, columns=fields,
                             values=list(values) if values is not None else None, kind='declared'))
    for table, references in RELATIONS.items():
        if table not in tables:
            continue
        fields = columns(db, table)
        for field, parent in references.items():
            if field not in fields or parent not in tables or (table, field, parent) in declared:
                continue
            for rowid, value in db.execute(
                f'SELECT c.rowid,c.{sql_name(field)} FROM {sql_name(table)} c '
                f'LEFT JOIN {sql_name(parent)} p ON p.id=c.{sql_name(field)} '
                f'WHERE c.{sql_name(field)} IS NOT NULL AND p.id IS NULL'
            ):
                failures.append(dict(table=table, rowid=rowid, parent=parent, fkid=None,
                                     columns=[field], values=[value], kind='model'))
    return failures


def metadata(root, offline):
    database = root / 'film.db'
    if linked(database.lstat()) or not database.is_file():
        raise ValueError('A regular film.db is required')
    uri = database.as_uri() + '?mode=ro'
    sidecars = {}
    for suffix in ('-wal', '-shm', '-journal'):
        try:
            record = Path(str(database) + suffix).lstat()
        except FileNotFoundError:
            continue
        if linked(record) or not stat.S_ISREG(record.st_mode):
            raise ValueError('Unexpected SQLite sidecar ' + suffix)
        sidecars[suffix] = record
    if offline:
        for suffix in ('-wal', '-journal'):
            if suffix in sidecars and sidecars[suffix].st_size:
                raise ValueError('Offline mode requires a checkpointed database without a nonempty ' + suffix)
        uri += '&immutable=1'
    else:
        # Even mode=ro can create -wal and -shm when the DB header enables WAL.
        with database.open('rb') as stream:
            header = stream.read(20)
        if header[18:20] == b'\x02\x02' and not {'-wal', '-shm'} <= sidecars.keys():
            raise ValueError('WAL sidecars unavailable. For a stopped, checkpointed library use --offline.')
    with closing(sqlite3.connect(uri, uri=True, timeout=15)) as db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if not {'photos', 'rolls'} <= tables:
            raise ValueError('Expected FilmGallery rolls and photos tables')
        fields = columns(db, 'photos')
        if 'id' not in fields or not fields.intersection(ASSETS):
            raise ValueError('Photos table must have an id and a supported asset reference')
        selected = [f for f in ('id', 'source_type', 'is_negative_source', 'deleted_at', 'content_hash', *ASSETS) if f in fields]
        integrity = [row[0] for row in db.execute('PRAGMA integrity_check')]
        foreign_keys = relationships(db, tables)
        rows = [dict(row) for row in db.execute('SELECT ' + ','.join(map(sql_name, selected)) + ' FROM photos ORDER BY id')]
        roll_count = db.execute('SELECT COUNT(*) FROM rolls').fetchone()[0]
    return integrity, foreign_keys, rows, roll_count, fields


def relative_asset(value):
    if not isinstance(value, str) or not value or '\x00' in value:
        return None
    relative = value.replace('\\', '/')
    if relative.startswith('/uploads/'):
        relative = relative[len('/uploads/'):]
    if any(part in ('', '.', '..') or ':' in part for part in relative.split('/')):
        return None
    if os.name == 'nt' and any(PureWindowsPath(part).is_reserved() or part.endswith(('.', ' '))
                               for part in relative.split('/')):
        return None
    return relative


def linked(st):
    return stat.S_ISLNK(st.st_mode) or bool(getattr(st, 'st_file_attributes', 0) & 0x400)


def open_asset(uploads, relative):
    parts = relative.split('/')
    if os.open in os.supports_dir_fd and hasattr(os, 'O_NOFOLLOW'):
        directory = os.open(uploads, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            for part in parts[:-1]:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
                os.close(directory)
                directory = child
            fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise ValueError('Expected regular file')
        return os.fdopen(fd, 'rb')
    path = uploads
    for part in parts:
        path = path / part
        if linked(path.lstat()):
            raise ValueError('Unexpected linked asset')
    if not path.is_file():
        raise ValueError('Expected regular file')
    return path.open('rb')


def inspect_file(uploads, path, hash_file):
    try:
        with open_asset(uploads, path) as stream:
            before = os.fstat(stream.fileno())
            if not stream.read(1):
                return 'empty', None
            if not hash_file:
                return 'ok', None
            stream.seek(0)
            digest = hashlib.sha256()
            for data in iter(lambda: stream.read(1024 * 1024), b''):
                digest.update(data)
            after = os.fstat(stream.fileno())
            if before.st_mtime_ns != after.st_mtime_ns or before.st_size != after.st_size:
                return 'changed', None
            return 'ok', digest.hexdigest()
    except FileNotFoundError:
        return 'missing', None
    except (ValueError, NotADirectoryError, IsADirectoryError):
        return 'unsafe', None
    except OSError as exc:
        import errno
        return ('unsafe' if exc.errno == errno.ELOOP else 'unreadable'), None


def thumb_source(field, row, paths, checked):
    target = paths[field]
    if field == 'negative_thumb_rel_path':
        candidates = ['negative_rel_path']
    elif field == 'positive_thumb_rel_path':
        candidates = ['positive_rel_path']
    elif row.get('source_type') == 'digital':
        candidates = ['positive_rel_path']
    elif re.fullmatch(r'rolls/([^/]+)/thumb/\1_[^/]+_pos-thumb\.jpe?g', target, re.I):
        candidates = ['positive_thumb_rel_path', 'positive_rel_path']
    elif re.fullmatch(r'rolls/([^/]+)/thumb/\1_[^/]+_neg-thumb\.jpe?g', target, re.I):
        candidates = ['negative_thumb_rel_path', 'negative_rel_path']
    elif paths.get('positive_thumb_rel_path') == target:
        candidates = ['positive_rel_path']
    elif paths.get('negative_thumb_rel_path') == target or row.get('is_negative_source') in (1, '1'):
        candidates = ['negative_thumb_rel_path', 'negative_rel_path']
    elif paths.get('negative_rel_path') and row.get('is_negative_source') not in (0, '0'):
        candidates = ['negative_rel_path'] if not (paths.get('positive_rel_path') or paths.get('full_rel_path')) else []
    else:
        candidates = ['full_rel_path', 'positive_rel_path']
    for source_field in candidates:
        path = paths.get(source_field)
        if path and checked[path][0] == 'ok':
            return {'field': source_field, 'path': path}
    return None


def audit(library, hash_originals=False, offline=False):
    root = Path(library).resolve(strict=True)
    uploads = root / 'uploads'
    if linked(uploads.lstat()) or not uploads.is_dir():
        raise ValueError('A regular uploads directory is required')
    integrity, foreign_keys, photos, rolls, fields = metadata(root, offline)
    checked = {}
    original_paths = set()
    non_thumb_paths = set()
    all_paths = {}
    for row in photos:
        paths = {f: relative_asset(row[f]) for f in ASSETS if row.get(f) not in (None, '')}
        all_paths[row['id']] = paths
        if paths.get('original_rel_path'):
            original_paths.add(paths['original_rel_path'])
        non_thumb_paths.update(paths[f] for f in IMAGES if paths.get(f))
    counts = {f: Counter() for f in ASSETS if f in fields}
    issues = []
    hashes = []
    missing_targets = defaultdict(list)
    for row in photos:
        paths = all_paths[row['id']]
        for path in paths.values():
            if path and path not in checked:
                checked[path] = inspect_file(uploads, path, hash_originals and path in original_paths)
        for field, path in paths.items():
            status, digest = checked[path] if path else ('unsafe', None)
            if field == 'original_rel_path' and digest:
                hashes.append(dict(photo_id=row['id'], path=path, sha256=digest))
                expected = row.get('content_hash')
                if (row.get('source_type') == 'digital' and isinstance(expected, str) and
                        re.fullmatch(r'[a-fA-F0-9]{64}', expected) and digest != expected.lower()):
                    status = 'hash_mismatch'
            counts[field]['references'] += 1
            counts[field][status] += 1
            if status == 'ok':
                continue
            raw = row.get(field)
            issue = dict(photo_id=row['id'], field=field, path=path or (raw if isinstance(raw, str) else None), status=status)
            if field in THUMBS and status == 'missing':
                issue['source'] = thumb_source(field, row, paths, checked)
                missing_targets[path].append(issue)
            issues.append(issue)
    for path, group in missing_targets.items():
        sources = {issue['source']['path'] if issue['source'] else None for issue in group}
        if path in non_thumb_paths or len(sources) > 1:
            for issue in group:
                issue['source'] = None
                issue['reason'] = 'overlapping_references'
    healthy = integrity == ['ok'] and not foreign_keys and not issues
    report = dict(ok=healthy, counts=dict(rolls=rolls, photos=len(photos),
                  active_photos=sum(row.get('deleted_at') is None for row in photos)),
                  integrity_check=integrity, foreign_keys=foreign_keys, assets=counts, issues=issues,
                  absent_asset_columns=[f for f in ASSETS if f not in fields])
    if hash_originals:
        report['original_hashes'] = hashes
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('library', help='Library root containing film.db and uploads/')
    parser.add_argument('--hash-originals', action='store_true', help='Read complete original files, emit SHA256 and check stored digital hashes')
    parser.add_argument('--offline', action='store_true', help='Only for a stopped, checkpointed library or a cold copy')
    args = parser.parse_args()
    try:
        report = audit(args.library, args.hash_originals, args.offline)
        result = 0 if report['ok'] else 1
    except (OSError, sqlite3.Error, ValueError) as exc:
        report = {'ok': False, 'error': str(exc)}
        result = 2
    print(json.dumps(report, ensure_ascii=True, indent=2))
    return result


if __name__ == '__main__':
    sys.exit(main())
