import hashlib
from contextlib import closing
import importlib.util
import io
import os
from pathlib import Path
import sqlite3
import tarfile
import tempfile
import unittest
from unittest import mock

spec = importlib.util.spec_from_file_location('restore_library', Path(__file__).resolve().parents[1] / 'restore-library.py')
restore = importlib.util.module_from_spec(spec)
spec.loader.exec_module(restore)


class RestoreTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.library = self.root / 'source'
        (self.library / 'uploads').mkdir(parents=True)
        with closing(sqlite3.connect(self.library / 'film.db')) as db:
            db.executescript('CREATE TABLE rolls(id INTEGER PRIMARY KEY); CREATE TABLE photos(id INTEGER PRIMARY KEY, roll_id INTEGER REFERENCES rolls(id));')
        (self.library / 'uploads' / 'original.jpg').write_bytes(b'image content')
        self.archive = self.root / 'backup.tar'
        self.target = self.root / 'restore'

    def tearDown(self):
        self.temp.cleanup()

    def make_archive(self, extra=None):
        with tarfile.open(self.archive, 'w') as tar:
            tar.add(self.library, arcname='.')
            if extra:
                extra(tar)

    def assert_rejected(self):
        with self.assertRaises((ValueError, OSError, sqlite3.Error, tarfile.TarError, EOFError)):
            restore.restore(self.archive, self.target)
        self.assertFalse(self.target.exists())
        self.assertEqual(list(self.root.glob('.restore.restore-*')), [])

    def test_real_backup_hardlink_and_checksum(self):
        os.link(self.library / 'uploads' / 'original.jpg', self.library / 'uploads' / 'copy.jpg')
        self.make_archive()
        digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        restore.restore(self.archive, self.target, digest)
        self.assertEqual((self.target / 'uploads' / 'copy.jpg').read_bytes(), b'image content')
        self.assertEqual(os.stat(self.target / 'uploads' / 'original.jpg').st_ino, os.stat(self.target / 'uploads' / 'copy.jpg').st_ino)
        with closing(sqlite3.connect(self.target / 'film.db')) as db:
            self.assertEqual(db.execute('PRAGMA integrity_check').fetchone(), ('ok',))

    def test_existing_target_and_wrong_checksum_are_preserved(self):
        self.make_archive()
        self.target.mkdir()
        (self.target / 'sentinel').write_bytes(b'keep')
        with self.assertRaises(FileExistsError):
            restore.restore(self.archive, self.target)
        self.assertEqual((self.target / 'sentinel').read_bytes(), b'keep')
        self.target.rename(self.root / 'old')
        with self.assertRaises(ValueError):
            restore.restore(self.archive, self.target, '0' * 64)
        self.assertFalse(self.target.exists())

    def test_missing_end_blocks_or_truncated_file_rejected(self):
        self.make_archive()
        raw = self.archive.read_bytes()
        for content in (raw[:-1], raw[:1024], raw[:-1024] + b'x' * 1024):
            self.archive.write_bytes(content)
            self.assert_rejected()

    def test_hidden_content_after_terminator_rejected(self):
        self.make_archive()
        self.archive.write_bytes(self.archive.read_bytes() + b'x' * 512 + bytes(1024))
        self.assert_rejected()

    def test_unsafe_members_rejected(self):
        def make_member(name, kind=tarfile.REGTYPE, link=''):
            def add(tar):
                member = tarfile.TarInfo(name)
                member.type = kind
                member.linkname = link
                member.size = 0
                tar.addfile(member, io.BytesIO(b'') if kind == tarfile.REGTYPE else None)
            return add
        for name, kind, link in [('../escape', tarfile.REGTYPE, ''), ('/absolute', tarfile.REGTYPE, ''),
                                 ('uploads/evil', tarfile.SYMTYPE, '../../outside'),
                                 ('uploads/link', tarfile.LNKTYPE, '../outside'),
                                 ('uploads/device', tarfile.CHRTYPE, '')]:
            with self.subTest(name=name):
                self.make_archive(make_member(name, kind, link))
                self.assert_rejected()
        self.assertFalse((self.root / 'escape').exists())

    def test_foreign_keys_and_database_structure_are_checked(self):
        with closing(sqlite3.connect(self.library / 'film.db')) as db:
            db.execute('INSERT INTO photos VALUES (1, 99)')
            db.commit()
        self.make_archive()
        self.assert_rejected()
        (self.library / 'film.db').write_bytes(b'not a database')
        self.make_archive()
        self.assert_rejected()

    def test_sidecar_validates_content_and_explicit_digest(self):
        self.make_archive()
        digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        sidecar = Path(str(self.archive) + '.sha256')
        sidecar.write_text(digest + '  ' + self.archive.name + '\n', encoding='utf-8')
        restore.restore(self.archive, self.target, digest)
        self.assertTrue(self.target.exists())
        self.target.rename(self.root / 'first-restore')
        raw = self.archive.read_bytes()
        offset = raw.index(b'image content')
        self.archive.write_bytes(raw[:offset] + b'X' + raw[offset + 1:])
        self.assert_rejected()
        self.make_archive()
        with self.assertRaises(ValueError):
            restore.restore(self.archive, self.target, '0' * 64)
        self.assertFalse(self.target.exists())

    def test_corrupt_and_wrong_filename_sidecars_rejected(self):
        self.make_archive()
        digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        sidecar = Path(str(self.archive) + '.sha256')
        for content in ('not a checksum\n', digest + '  other.tar\n', digest + '  backup.tar\nextra\n',
                        'z' * 64 + '  backup.tar\n'):
            with self.subTest(content=content):
                sidecar.write_text(content, encoding='utf-8')
                self.assert_rejected()

    @unittest.skipIf(os.name == 'nt', 'POSIX mode semantics')
    def test_files_are_private_during_extraction(self):
        self.make_archive()
        original_copy = restore.shutil.copyfileobj
        observed = []
        def inspect(source, output, length):
            # fdopen exposes an integer name; inspect the descriptor directly.
            mode = os.fstat(output.fileno()).st_mode & 0o777
            observed.append(mode)
            return original_copy(source, output, length)
        with mock.patch.object(restore.shutil, 'copyfileobj', side_effect=inspect):
            restore.restore(self.archive, self.target)
        self.assertTrue(observed)
        self.assertTrue(all(mode & 0o077 == 0 for mode in observed))

    @unittest.skipUnless(os.name == 'nt', 'Windows path length')
    def test_long_windows_destination(self):
        self.make_archive()
        parent = restore.filesystem_path(self.root / ('a' * 95) / ('b' * 95) / ('c' * 70))
        parent.mkdir(parents=True)
        try:
            dest = parent / 'restored'
            restore.restore(self.archive, dest)
            self.assertEqual((dest / 'uploads' / 'original.jpg').read_bytes(), b'image content')
        finally:
            import shutil
            shutil.rmtree(restore.filesystem_path(self.root / ('a' * 95)))

    def test_atomic_rename_refuses_existing_directory(self):
        src = self.root / 'staging'
        src.mkdir()
        self.target.mkdir()
        with self.assertRaises(OSError):
            restore.rename_new(src, self.target)
        self.assertTrue(src.is_dir())
        self.assertTrue(self.target.is_dir())


if __name__ == '__main__':
    unittest.main()
