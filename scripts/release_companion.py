"""Resolve the Hub selector and run verified Linux companion binaries."""

import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile


SELECTOR = Path('/etc/systemd/system/dsh-bridge.service.d/zzzz-release.conf')
RELEASES = Path('/opt/dsh-bridge-rollouts/releases')
TAG = r'hub-v(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}'
LIMIT = 64 * 1024 * 1024


def selected_package(selector, releases):
    if not selector.exists():
        return None  # The Hub has rolled back to the original systemd unit.
    match = re.search(r'^ExecStart=/\S+/node ' + re.escape(str(releases)) +
                      r'/(' + TAG + r')/apps/server/src/index\.js$', selector.read_text(), re.M)
    if not match:
        raise ValueError('unrecognized Hub release selector')
    return json.loads((releases / match[1] / 'apps/server/package.json').read_text())


def checked(path, digest):
    return path.is_file() and path.stat().st_size <= LIMIT and hashlib.sha256(path.read_bytes()).hexdigest() == digest


def prepare_binary(cache, runtime, url, digest, member_path, executable):
    archive = cache / (digest + '.tar.gz')
    if not checked(archive, digest):
        with tempfile.TemporaryDirectory(dir=cache) as staging:
            download = Path(staging) / 'archive'
            subprocess.run(['/usr/bin/curl', '-fsSL', '--proto', '=https', '--proto-redir', '=https',
                            '--max-time', '120', '--retry', '2', '--max-filesize', str(LIMIT),
                            '-o', str(download), url], check=True)
            if not checked(download, digest):
                raise ValueError('distribution SHA-256 mismatch')
            download.replace(archive)
    binary = runtime / executable
    with tarfile.open(archive, 'r:gz') as source, tempfile.TemporaryDirectory(dir=runtime) as staging:
        member = source.getmember(member_path)
        if not member.isfile() or not 0 < member.size <= LIMIT:
            raise ValueError('invalid executable in verified distribution')
        target = Path(staging) / executable
        with target.open('xb') as out, source.extractfile(member) as stream:
            shutil.copyfileobj(stream, out)
        target.chmod(0o500)
        target.replace(binary)
    return binary
