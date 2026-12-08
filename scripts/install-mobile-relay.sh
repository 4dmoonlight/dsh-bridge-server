#!/usr/bin/env bash
# Install the service once. Hub tags select the unprivileged relay binary.
set -euo pipefail
umask 077
[[ $EUID == 0 && $(uname -s) == Linux ]] || { echo 'Requires root on Linux with systemd.' >&2; exit 1; }
source_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
conf=/etc/dsh-bridge-mobile-relay
lib=/usr/local/lib/dsh-bridge-mobile-relay
systemctl is-active --quiet dsh-bridge-release.timer
exec 9>/run/dsh-bridge-mobile-relay-install.lock
flock -x 9
install -d -m 0700 "$conf"
if [[ ! -e $conf/registration.env ]]; then
  tmp=$(mktemp "$conf/.registration.XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  { printf 'TUNNEL_REGISTER_SECRET='; openssl rand -hex 32; } > "$tmp"
  mv -T -- "$tmp" "$conf/registration.env"
fi
grep -Eq '^TUNNEL_REGISTER_SECRET=[a-f0-9]{64}$' "$conf/registration.env" || { echo 'Invalid registration.env.' >&2; exit 1; }
install -d -m 0755 "$lib"
for name in release_companion.py run-mobile-relay.py; do
  install -m 0644 "$source_dir/$name" "$lib/$name.new"
  mv -fT "$lib/$name.new" "$lib/$name"
done
unit=/etc/systemd/system/dsh-bridge-mobile-relay.service
install -m 0644 "$source_dir/dsh-bridge-mobile-relay.service" "$unit.new"
mv -fT "$unit.new" "$unit"
systemctl daemon-reload
systemctl enable --now dsh-bridge-mobile-relay.service
