"""Regression coverage for the standalone NAS integrity command."""
import hashlib
import importlib.util
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

CLI = Path(__file__).resolve().parents[1] / 'check-library.py'
SPEC = importlib.util.spec_from_file_location('check_library', CLI)
checker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checker)


class LibraryCheck(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.uploads = self.root / 'uploads'
        self.uploads.mkdir()
        self.database = self.root / 'film.db'
        self.db = sqlite3.connect(self.database)
        self.addCleanup(self.db.close)
        self.db.executescript('''
            CREATE TABLE equip_lenses(id INTEGER PRIMARY KEY);
            CREATE TABLE rolls(id INTEGER PRIMARY KEY, lens_equip_id INTEGER REFERENCES equip_lenses(id));
            CREATE TABLE locations(id INTEGER PRIMARY KEY);
            INSERT INTO rolls VALUES(1,NULL);
            CREATE TABLE photos(id INTEGER PRIMARY KEY, roll_id INTEGER REFERENCES rolls(id),
                                location_id INTEGER, source_type TEXT, is_negative_source INTEGER,
                                content_hash TEXT, deleted_at TEXT, ''' +
                              ','.join(f + ' TEXT' for f in checker.ASSETS) + ')')

    def file(self, name, payload=b'photo'):
        path = self.uploads / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(payload)
        return name

    def photo(self, **values):
        sql = 'INSERT INTO photos (' + ','.join(values) + ') VALUES (' + ','.join('?' for _ in values) + ')'
        self.db.execute(sql, tuple(values.values()))
        self.db.commit()

    def cli(self, *flags):
        run = subprocess.run([sys.executable, str(CLI), str(self.root), *flags], capture_output=True)
        return run.returncode, json.loads(run.stdout)

    def test_checks_all_seven_and_hashes_deleted_original(self):
        image = self.file('digital/1/a.jpg')
        checksum = hashlib.sha256(b'photo').hexdigest()
        self.photo(id=7, source_type='digital', deleted_at='2020-02-01', content_hash=checksum,
                   **{field: '/uploads/' + image for field in checker.ASSETS})
        before = (self.database.read_bytes(), self.database.stat().st_mtime_ns)
        status, report = self.cli('--offline', '--hash-originals')
        self.assertEqual(status, 0)
        self.assertEqual(report['counts'], {'rolls': 1, 'photos': 1, 'active_photos': 0})
        self.assertEqual(report['original_hashes'], [dict(photo_id=7, path=image, sha256=checksum)])
        self.assertEqual(report['assets'], {field: {'references': 1, 'ok': 1} for field in checker.ASSETS})
        self.assertEqual(before, (self.database.read_bytes(), self.database.stat().st_mtime_ns))
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ['film.db', 'uploads'])
        self.db.execute('UPDATE photos SET content_hash=?', ('0' * 64,))
        self.db.commit()
        self.assertEqual(self.cli('--hash-originals')[1]['issues'][0]['status'], 'hash_mismatch')

    def test_dangling_declared_and_model_references(self):
        self.db.execute('UPDATE rolls SET lens_equip_id=99')
        self.photo(id=11, location_id=4, roll_id=1)
        status, report = self.cli()
        self.assertEqual(status, 1)
        problems = {(r['table'], r['rowid'], r['columns'][0], r['values'][0], r['kind']) for r in report['foreign_keys']}
        self.assertEqual(problems, {('rolls', 1, 'lens_equip_id', 99, 'declared'),
                                    ('photos', 11, 'location_id', 4, 'model')})

    def test_negative_upload_with_new_positive_thumb_uses_exact_variant(self):
        self.photo(id=3, is_negative_source=1, source_type='film', thumb_rel_path='rolls/4/thumb/4_3_pos-thumb.jpg',
                   negative_rel_path=self.file('neg.tif'), positive_rel_path=self.file('pos.jpg'),
                   positive_thumb_rel_path=self.file('smaller.jpg'))
        issue, = checker.audit(self.root)['issues']
        self.assertEqual(issue['source'], {'field': 'positive_thumb_rel_path', 'path': 'smaller.jpg'})
        (self.uploads / 'smaller.jpg').unlink()
        report = checker.audit(self.root)
        for issue in report['issues']:
            self.assertEqual(issue['source'], {'field': 'positive_rel_path', 'path': 'pos.jpg'})
        self.db.execute("UPDATE photos SET thumb_rel_path='rolls/4/thumb/4_3-thumb.jpg'")
        self.db.commit()
        issue = next(i for i in checker.audit(self.root)['issues'] if i['field'] == 'thumb_rel_path')
        self.assertEqual(issue['source'], {'field': 'negative_rel_path', 'path': 'neg.tif'})

    def test_digital_and_dedicated_thumbs_do_not_cross_variants(self):
        self.photo(id=1, source_type='digital', is_negative_source=1, full_rel_path=self.file('original.jpg'),
                   negative_rel_path=self.file('negative.jpg'), thumb_rel_path='digital/thumb.jpg',
                   negative_thumb_rel_path='negative-thumb.jpg', positive_thumb_rel_path='positive-thumb.jpg')
        issues = {i['field']: i for i in checker.audit(self.root)['issues']}
        self.assertIsNone(issues['thumb_rel_path']['source'])
        self.assertIsNone(issues['positive_thumb_rel_path']['source'])
        self.assertEqual(issues['negative_thumb_rel_path']['source']['field'], 'negative_rel_path')

    def test_shared_missing_target_cannot_overwrite_full_or_choose_between_sources(self):
        self.photo(id=1, thumb_rel_path='collision', positive_rel_path=self.file('a'), source_type='digital')
        self.photo(id=2, thumb_rel_path='collision', positive_rel_path=self.file('b'), source_type='digital')
        self.photo(id=3, negative_thumb_rel_path='protected', negative_rel_path='a')
        self.photo(id=4, full_rel_path='protected')
        thumbs = [i for i in checker.audit(self.root)['issues'] if i['field'] in checker.THUMBS]
        self.assertEqual(len(thumbs), 3)
        self.assertTrue(all(i['source'] is None and i['reason'] == 'overlapping_references' for i in thumbs))

    def test_unsafe_missing_unreadable_and_empty_are_distinct(self):
        self.photo(id=2, original_rel_path='../escape', full_rel_path='C:/tmp/outside', negative_rel_path='absent',
                   positive_rel_path=self.file('empty', b''), thumb_rel_path='denied')
        underlying = checker.open_asset

        def open_fixture(uploads, relative):
            if relative == 'denied':
                raise PermissionError('fixture file access denied')
            return underlying(uploads, relative)

        with patch.object(checker, 'open_asset', open_fixture):
            issues = {i['field']: i['status'] for i in checker.audit(self.root)['issues']}
        self.assertEqual(issues, {'original_rel_path': 'unsafe', 'full_rel_path': 'unsafe',
                                  'negative_rel_path': 'missing', 'positive_rel_path': 'empty', 'thumb_rel_path': 'unreadable'})

    def test_linked_file_is_unsafe(self):
        try:
            (self.uploads / 'linked').symlink_to(self.database)
        except OSError as exc:
            self.skipTest(str(exc))
        self.photo(id=2, full_rel_path='linked')
        issue, = checker.audit(self.root)['issues']
        self.assertEqual(issue['status'], 'unsafe')

    def test_default_reads_live_committed_wal_and_offline_refuses_it(self):
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA wal_autocheckpoint=0')
        self.photo(id=4, full_rel_path=self.file('image'))
        self.db.execute("INSERT INTO photos (id,thumb_rel_path) VALUES (5,'uncommitted')")
        status, result = self.cli()
        self.assertEqual(status, 0)
        self.assertEqual(result['counts']['photos'], 1)
        self.assertEqual(self.cli('--offline')[0], 2)

    def test_checkpointed_wal_mode_never_creates_sidecars(self):
        self.db.execute('PRAGMA journal_mode=WAL')
        self.photo(id=4, full_rel_path=self.file('image'))
        self.db.close()
        self.assertEqual(self.cli()[0], 2)
        self.assertEqual(self.cli('--offline')[0], 0)
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ['film.db', 'uploads'])

    def test_legacy_schema_reports_absent_columns_and_checks_remaining_refs(self):
        self.db.executescript('DROP TABLE photos; CREATE TABLE photos(id INTEGER PRIMARY KEY, full_rel_path TEXT);')
        self.photo(id=8, full_rel_path='missing')
        report = checker.audit(self.root)
        self.assertEqual(set(report['absent_asset_columns']), set(checker.ASSETS) - {'full_rel_path'})
        self.assertEqual(report['issues'], [dict(photo_id=8, field='full_rel_path', path='missing', status='missing')])


if __name__ == '__main__':
    unittest.main()
