import hashlib
import io
import json
from pathlib import Path
import runpy
import tarfile
import tempfile
import unittest
from unittest.mock import patch


frp = runpy.run_path(str(Path(__file__).with_name('run-mobile-frps.py')))


class MobileFrpsTests(unittest.TestCase):
    def test_follow_selected_tag_and_rollback(self):
        with tempfile.TemporaryDirectory() as root:
            releases = Path(root, 'releases')
            selector = Path(root, 'selector')
            def select():
                return frp['selected_package'](selector, releases)

            self.assertIsNone(select())
            for tag, manifest in [('hub-v1.0.1', {'mobileFrp': {'version': '0.72.0', 'linux_arm64': 'a' * 64}}),
                                  ('hub-v1.0.0', {})]:
                package = releases / tag / 'apps/server/package.json'
                package.parent.mkdir(parents=True)
                package.write_text(json.dumps(manifest))
                selector.write_text(f'[Service]\nExecStart=\nExecStart=/usr/bin/node {package.parent}/src/index.js\n')
                pin = frp['distribution'](select(), 'aarch64')
                if tag == 'hub-v1.0.1':
                    self.assertEqual(pin, ('0.72.0', 'frp_0.72.0_linux_arm64', 'a' * 64))
                else:
                    self.assertIsNone(pin)
            selector.write_text('ExecStart=/usr/bin/node /unrelated/index.js')
            with self.assertRaises(ValueError):
                select()

    def test_verified_cache_and_failed_replacement(self):
        with tempfile.TemporaryDirectory() as root:
            cache = Path(root, 'cache')
            runtime = Path(root, 'run')
            cache.mkdir()
            runtime.mkdir()
            name = 'frp_0.72.0_linux_amd64'
            archive = cache / 'fixture.tar.gz'
            with tarfile.open(archive, 'w:gz') as stream:
                member = tarfile.TarInfo(name + '/frps')
                member.size = 4
                stream.addfile(member, io.BytesIO(b'test'))
            digest = hashlib.sha256(archive.read_bytes()).hexdigest()
            archive = archive.rename(cache / (digest + '.tar.gz'))
            pin = ('0.72.0', name, digest)
            with patch('subprocess.run', side_effect=AssertionError('unexpected download')):
                self.assertEqual(frp['prepare'](cache, runtime, pin).read_bytes(), b'test')
            archive.write_bytes(b'corrupt')

            def invalid_download(args, check):
                Path(args[args.index('-o') + 1]).write_bytes(b'wrong archive')

            with patch('subprocess.run', side_effect=invalid_download), self.assertRaisesRegex(ValueError, 'SHA-256'):
                frp['prepare'](cache, runtime, pin)
            self.assertEqual((runtime / 'frps').read_bytes(), b'test')


if __name__ == '__main__':
    unittest.main()
