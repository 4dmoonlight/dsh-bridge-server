#!/usr/bin/env bash
# Install the separate STCP listener on an existing release-managed systemd Hub.
set -euo pipefail
umask 077
[[ $EUID == 0 && $(uname -s) == Linux ]] || { echo 'Requires root on Linux with systemd.' >&2; exit 1; }
host=${1:-}
port=${2:-6010}
[[ $# -le 2 && $host =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*[a-zA-Z0-9]$ && $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 ]] ||
  { echo 'Usage: install-google-stcp.sh FRP_DNS_NAME [PORT]' >&2; exit 2; }
src=$(cd "$(dirname "$0")" && pwd -P)
systemctl is-active --quiet dsh-bridge-release.timer
exec 9>/run/dsh-bridge-stcp-install.lock
flock -x 9
dir=/etc/dsh-bridge-stcp
if [[ ! -d $dir ]]; then
  stage=$(mktemp -d /etc/.dsh-stcp.XXXXXXXX)
  trap 'rm -rf -- "$stage"' EXIT
  openssl req -x509 -newkey rsa:3072 -nodes -days 730 -subj "/CN=$host" -addext "subjectAltName=DNS:$host" \
    -keyout "$stage/tls.key" -out "$stage/ca.pem" 2>/dev/null
  chmod 0644 "$stage/ca.pem"
  chmod 0755 "$stage"
  mv -T "$stage" "$dir"
fi
openssl x509 -in "$dir/ca.pem" -checkhost "$host" -noout | grep -Fq 'does match certificate' || { echo 'Certificate does not match host' >&2; exit 1; }
cat > "$dir/frps.toml.new" <<TOML
bindPort = $port
proxyBindAddr = "127.0.0.1"
maxPortsPerClient = 1
transport.tls.force = true
transport.tls.certFile = "{{ .Envs.CREDENTIALS_DIRECTORY }}/ca.pem"
transport.tls.keyFile = "{{ .Envs.CREDENTIALS_DIRECTORY }}/tls.key"
[[httpPlugins]]
name = "google-devices"
addr = "127.0.0.1:18791"
path = "/frp"
ops = ["Login", "NewProxy"]
TOML
mv -fT "$dir/frps.toml.new" "$dir/frps.toml"
lib=/usr/local/lib/dsh-bridge-stcp
install -d -m 0755 "$lib" /etc/systemd/system/dsh-bridge.service.d
for file in run-mobile-frps.py release_companion.py; do
  install -m 0644 "$src/$file" "$lib/$file.new"
  mv -fT "$lib/$file.new" "$lib/$file"
done
drop=/etc/systemd/system/dsh-bridge.service.d/google-stcp.conf
cat > "$drop.new" <<UNIT
[Service]
Environment=BRIDGE_STCP_HOST=$host BRIDGE_STCP_PORT=$port BRIDGE_STCP_CA_FILE=$dir/ca.pem
UNIT
mv -fT "$drop.new" "$drop"
unit=/etc/systemd/system/dsh-bridge-stcp.service
install -m 0644 "$src/dsh-bridge-stcp.service" "$unit.new"
mv -fT "$unit.new" "$unit"
systemctl daemon-reload
systemctl enable dsh-bridge-stcp.service
systemctl restart dsh-bridge.service
systemctl is-active --quiet dsh-bridge.service
systemctl is-active --quiet dsh-bridge-stcp.service
