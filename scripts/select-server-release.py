"""Select the newest published Hub build from paginated GitHub releases."""

import json
import re
import sys


STABLE = re.compile(r'hub-v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})')


def select(releases, published_tag):
    minimum = STABLE.fullmatch(published_tag)
    if not minimum:
        raise ValueError(f'invalid published tag: {published_tag}')
    candidates = {}
    for release in releases:
        match = STABLE.fullmatch(release['tag_name'])
        if match and not release['draft'] and not release['prerelease']:
            candidates[tuple(map(int, match.groups()))] = release
    if not candidates:
        raise ValueError('no published Hub build found')

    highest = max(candidates)
    if highest < tuple(map(int, minimum.groups())):
        raise ValueError(f'release list does not yet include {published_tag} or a newer build')
    newest = candidates[highest]
    tag = newest['tag_name']
    names = {asset['name'] for asset in newest['assets'] if asset['state'] == 'uploaded' and asset['size'] > 0}
    if not {f'dsh-hub-{tag}.tar.gz', f'dsh-hub-{tag}.sha256'} <= names:
        raise ValueError(f'incomplete release assets for {tag}')
    return tag


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit('usage: select-server-release.py <published-tag>')
    try:
        print(select((json.loads(line) for line in sys.stdin), sys.argv[1]))
    except ValueError as error:
        sys.exit(str(error))
