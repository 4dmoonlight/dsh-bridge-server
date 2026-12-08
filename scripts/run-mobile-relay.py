#!/usr/bin/env python3
"""Start the mobile relay built and tested alongside the selected Hub."""

import os
from pathlib import Path
import platform
import re

from release_companion import RELEASES, SELECTOR, TAG, prepare_binary, selected_package


def distribution(package, arch):
    pin = (package or {}).get('mobileRelay')
    if pin is None:
        return None
    repo, tag = pin['repository'], pin['tag']
    if (not re.fullmatch(r'[\w-]+/[\w.-]+', repo, re.ASCII) or repo.split('/')[1] in {'.', '..'}
            or not re.fullmatch(TAG, tag) or arch not in {'x86_64', 'aarch64'}):
        raise ValueError('invalid mobile relay release')
    digest = pin['sha256'][arch]
    if not re.fullmatch('[a-f0-9]{64}', digest):
        raise ValueError('invalid mobile relay SHA-256')
    return f'https://github.com/{repo}/releases/download/{tag}/dsh-mobile-relay-linux-{arch}.tar.gz', digest


def main():
    pin = distribution(selected_package(SELECTOR, RELEASES), platform.machine())
    if pin is None:
        print('Selected Hub release has no mobile relay.')
        return
    if not os.environ.get('TUNNEL_REGISTER_SECRET', '').strip():
        raise ValueError('mobile relay requires a host registration secret')
    binary = prepare_binary(Path(os.environ['CACHE_DIRECTORY']), Path(os.environ['RUNTIME_DIRECTORY']),
                            *pin, 'dsh-relay', 'dsh-relay')
    os.execl(binary, 'dsh-relay')


if __name__ == '__main__':
    main()
