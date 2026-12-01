#!/bin/bash
# Installs a relay of one's own for the tunnel as the system service orzen-derp, on a Linux server
# that devices can reach: Tailscale's derper, built by scripts/build-tunnel.sh derp. With a host
# name, give it a certificate some other way and use --certdir; with an IP address it makes a
# self-signed one and prints the fingerprint. What it prints at the end goes into the Host's
# "自己的中继" setting. Anyone who knows the address can pass traffic through it; what passes is
# encrypted end to end, so it costs only bandwidth.
#   install-derp.sh <derper> <host name or IP> [port] [stun port]
set -euo pipefail
BINARY="${1:?需要 derper 程序的路径}"
HOST="${2:?需要这台机器的域名或 IP}"
PORT="${3:-8445}"
STUN="${4:-3479}"
DIR=/opt/orzen-derp
install -d -m 700 "$DIR" "$DIR/certs"
install -m 755 "$BINARY" "$DIR/derper"
cat > /etc/systemd/system/orzen-derp.service <<UNIT
[Unit]
Description=OrZen tunnel relay
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$DIR/derper -a :$PORT -http-port -1 -stun-port $STUN --certmode manual --certdir $DIR/certs --hostname $HOST -c $DIR/derper.key
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable orzen-derp.service >/dev/null
systemctl restart orzen-derp.service
for _ in $(seq 1 20); do
  CERT="$(journalctl -u orzen-derp.service -n 40 --no-pager 2>/dev/null | grep -o 'sha256-raw:[0-9a-f]*' | tail -1 || true)"
  [ -n "$CERT" ] && break
  sleep 0.5
done
echo "$HOST:$PORT?${CERT:+cert=$CERT&}stun=$STUN"
