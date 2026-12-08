from pathlib import Path
import runpy
import unittest


relay = runpy.run_path(str(Path(__file__).with_name('run-mobile-relay.py')))


class MobileRelayTests(unittest.TestCase):
    def test_select_architecture_and_hub_tag(self):
        pin = {'repository': 'example/bridge', 'tag': 'hub-v1.2.3',
               'sha256': {'aarch64': 'a' * 64, 'x86_64': 'b' * 64}}
        package = {'mobileRelay': pin}
        for arch, expected in pin['sha256'].items():
            url, digest = relay['distribution'](package, arch)
            self.assertEqual(url, f'https://github.com/example/bridge/releases/download/hub-v1.2.3/dsh-mobile-relay-linux-{arch}.tar.gz')
            self.assertEqual(digest, expected)
        self.assertIsNone(relay['distribution']({}, 'x86_64'))
        with self.assertRaises(ValueError):
            relay['distribution'](package, 'unknown')
        pin['sha256']['x86_64'] = ''
        with self.assertRaises(ValueError):
            relay['distribution'](package, 'x86_64')
