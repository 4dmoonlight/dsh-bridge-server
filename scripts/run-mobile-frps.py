#!/usr/bin/env python3
"""Run the frps pinned by the locally selected Hub release, as the FRP service user."""

import os
from pathlib import Path
import platform
import re

from release_companion import RELEASES, SELECTOR, prepare_binary, selected_package


def distribution(package, machine):
    config = package.get('mobileFrp') if package is not None else None
    if config is None:
        return None  # Includes releases from before the optional service existed.
    arch = {'x86_64': 'amd64', 'aarch64': 'arm64'}[machine]
    version, digest = config['version'], config['linux_' + arch]
    if not re.fullmatch(r'\d{1,4}\.\d{1,4}\.\d{1,4}', version) or not re.fullmatch('[a-f0-9]{64}', digest):
        raise ValueError('invalid mobileFrp release pin')
    return version, f'frp_{version}_linux_{arch}', digest


def prepare(cache, runtime, pin):
    version, name, digest = pin
    url = f'https://github.com/fatedier/frp/releases/download/v{version}/{name}.tar.gz'
    return prepare_binary(cache, runtime, url, digest, f'{name}/frps', 'frps')


def main():
    pin = distribution(selected_package(SELECTOR, RELEASES), platform.machine())
    if pin is None:
        print('Selected Hub release has no mobile FRP service.')
        return
    binary = prepare(Path(os.environ['CACHE_DIRECTORY']), Path(os.environ['RUNTIME_DIRECTORY']), pin)
    config = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'frps.toml'
    os.execl(binary, 'frps', '-c', str(config))


if __name__ == '__main__':
    main()
