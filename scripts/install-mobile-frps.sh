#!/usr/bin/env bash
# Bootstrap the optional systemd companion once, from an operator-reviewed checkout.
set -euo pipefail
umask 077
[[ $# == 1 && $1 =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$ ]] || {
  echo 'Usage: sudo bash scripts/install-mobile-frps.sh PUBLIC_IPV4_OR_DNS_NAME' >&2
  exit 2
}
[[ $EUID == 0 && $(uname -s) == Linux ]] || { echo 'Requires root on Linux with systemd.' >&2; exit 1; }
source_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
conf=/etc/dsh-bridge-frp
lib=/usr/local/lib/dsh-bridge-frp
systemctl is-active --quiet dsh-bridge-release.timer
exec 9>/run/dsh-bridge-frp-install.lock
flock -x 9
if [[ ! -e $conf && ! -L $conf ]]; then
  stage=$(mktemp -d /etc/.dsh-bridge-frp.XXXXXXXX)
  trap 'rm -rf -- "$stage"' EXIT
  openssl rand -hex 32 > "$stage/token"
  openssl req -x509 -newkey rsa:3072 -nodes -days 730 \
    -subj /CN=dsh-mobile-frps -addext subjectAltName=DNS:dsh-mobile-frps \
    -keyout "$stage/frps.key" -out "$stage/frps.crt" 2>/dev/null
  cat > "$stage/frps.toml" <<'TOML'
bindAddr = "0.0.0.0"
bindPort = 7000
proxyBindAddr = "0.0.0.0"
allowPorts = [{ single = 6000 }]
maxPortsPerClient = 1
auth.method = "token"
auth.tokenSource.type = "file"
auth.tokenSource.file.path = "{{ .Envs.CREDENTIALS_DIRECTORY }}/token"
transport.tls.force = true
transport.tls.certFile = "{{ .Envs.CREDENTIALS_DIRECTORY }}/frps.crt"
transport.tls.keyFile = "{{ .Envs.CREDENTIALS_DIRECTORY }}/frps.key"
TOML
  cat > "$stage/frpc.toml" <<TOML
serverAddr = "$1"
serverPort = 7000
auth.method = "token"
auth.tokenSource.type = "file"
auth.tokenSource.file.path = "{{ .Envs.HOME }}/.config/dsh-bridge-frp/token"
transport.tls.enable = true
transport.tls.serverName = "dsh-mobile-frps"
transport.tls.trustedCaFile = "{{ .Envs.HOME }}/.config/dsh-bridge-frp/frps.crt"

[[proxies]]
name = "dsh-mobile"
type = "tcp"
localIP = "127.0.0.1"
localPort = 51887
remotePort = 6000
TOML
  mv -T -- "$stage" "$conf"
fi
[[ ! -L $conf && $(stat -c '%u:%a' "$conf") == 0:700 ]] || { echo 'Unsafe FRP configuration directory.' >&2; exit 1; }
for name in token frps.key frps.crt frpc.toml frps.toml; do
  [[ -s $conf/$name && ! -L $conf/$name ]] || { echo "Missing FRP configuration: $name" >&2; exit 1; }
done
grep -Fxq "serverAddr = \"$1\"" "$conf/frpc.toml" || { echo 'Existing client configuration uses a different server address.' >&2; exit 1; }
install -d -m 0755 "$lib"
install -m 0644 "$source_dir/release_companion.py" "$lib/release_companion.py.new"
mv -fT "$lib/release_companion.py.new" "$lib/release_companion.py"
install -m 0644 "$source_dir/run-mobile-frps.py" "$lib/run-mobile-frps.py.new"
mv -fT "$lib/run-mobile-frps.py.new" "$lib/run-mobile-frps.py"
unit=/etc/systemd/system/dsh-bridge-frps.service
install -m 0644 "$source_dir/dsh-bridge-frps.service" "$unit.new"
mv -fT "$unit.new" "$unit"
systemctl daemon-reload
systemctl enable --now dsh-bridge-frps.service
echo 'Mobile FRP enabled. The selected Hub tag supplies the frps version.'
