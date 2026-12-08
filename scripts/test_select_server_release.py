import importlib.util
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location('select_release', Path(__file__).with_name('select-server-release.py'))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


def build(tag, **changes):
    return {
        'tag_name': tag, 'author': {'login': 'github-actions[bot]'},
        'body': 'Hub server built from commit ' + 'a' * 40 + '.',
        'draft': False, 'prerelease': False,
        'assets': [{'name': f'dsh-hub-{tag}.{suffix}', 'size': 123, 'state': 'uploaded'}
                   for suffix in ('tar.gz', 'sha256')],
        **changes,
    }


class PromotionTests(unittest.TestCase):
    def test_late_older_publication_and_coalesced_promotions_keep_highest_version(self):
        published = []
        for patch in [10, 9, 8]:
            # Simulate three independent publishers that finish in reverse order.
            published.insert(0, build(f'hub-v0.1.{patch}'))
            self.assertEqual(module.select(published, f'hub-v0.1.{patch}'), 'hub-v0.1.10')

    def test_stale_listing_cannot_promote_below_the_published_tag(self):
        with self.assertRaisesRegex(ValueError, 'does not yet include hub-v0.1.10'):
            module.select([build('hub-v0.1.9')], 'hub-v0.1.10')
        self.assertEqual(module.select([build('hub-v0.1.11')], 'hub-v0.1.10'), 'hub-v0.1.11')

    def test_only_published_stable_hub_builds_participate(self):
        releases = [build('hub-v1.0.0'), build('hub-v2.0.0', draft=True),
                    build('hub-v3.0.0', prerelease=True), build('hub-v4.0.0-rc.1'),
                    build('hub-v1.1.0', author={'login': 'maintainer'}, body='Edited release notes'),
                    build('plugin-v7.0.0')]
        self.assertEqual(module.select(releases, 'hub-v1.0.0'), 'hub-v1.1.0')

    def test_incomplete_build_cannot_promote_an_older_release(self):
        with self.assertRaisesRegex(ValueError, 'incomplete release assets'):
            module.select([build('hub-v1.0.0'), build('hub-v1.1.0', assets=[])], 'hub-v1.0.0')


if __name__ == '__main__':
    unittest.main()
