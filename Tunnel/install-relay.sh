#!/bin/bash
# Installs a relay of one's own for the tunnel as the system service orzen-relay, on a Linux server
# (x64 or arm64, with systemd) that devices can reach: Tailscale's derper, which every OrZen release
# carries. What it prints at the end goes into the Host's "自己的中继" (Custom Relay) setting.
#   curl -fsSL https://github.com/aha-duoduoduo/OrZen/releases/latest/download/install-relay.sh | sudo bash
#   … | sudo bash -s -- [IP or host name] [port] [STUN port]
# Run again it updates the program and prints the same line: the certificate is kept. With an IP
# address the relay signs its own certificate, and the line holds its fingerprint; a host name needs
# <name>.crt and <name>.key in /var/lib/orzen-relay/certs first. Anyone who knows the address can
# pass traffic through it; what passes is encrypted end to end, so it costs only bandwidth.
# ORZEN_RELAY_FROM takes the program from elsewhere: file:///<folder> for one built here by
# scripts/build-tunnel.sh relay.
set -euo pipefail

fail() { echo "$1" >&2; exit 1; }

# The address the server has on the internet: a public one on an interface of its own, else (Oracle
# and AWS give it a private one) the one it is seen by. Its own goes first, as a server that sends
# its traffic out through WARP or a proxy is seen by theirs. IPv4 alone: such a proxy can answer a
# request made over IPv4 with an IPv6 address.
public_address() {
  local private='^(10|127|169\.254|192\.168|172\.(1[6-9]|2[0-9]|3[01])|198\.1[89]|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7]))\.'
  {
    ip -4 -o addr show scope global 2>/dev/null | awk '{ sub("/.*", "", $4); print $4 }'
    curl -4 -fsS --max-time 10 https://api.ipify.org 2>/dev/null && echo
    curl -4 -fsS --max-time 10 https://cloudflare.com/cdn-cgi/trace 2>/dev/null | sed -n 's/^ip=//p'
  } | grep -E '^[0-9]+(\.[0-9]+){3}$' | grep -Ev "$private" | head -1 || true
}

# Lets the two ports through the server's own firewall. Oracle's Ubuntu has neither ufw nor
# firewalld but iptables rules that end in a REJECT; there the service opens them as it starts, so
# the rules the server keeps are not rewritten. Prints the unit's lines for that.
open_ports() {
  local port="$1" stun="$2"
  if command -v ufw > /dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    ufw allow "$port/tcp" > /dev/null && ufw allow "$stun/udp" > /dev/null
  elif command -v firewall-cmd > /dev/null && firewall-cmd --state > /dev/null 2>&1; then
    firewall-cmd -q --permanent --add-port="$port/tcp" --add-port="$stun/udp" && firewall-cmd -q --add-port="$port/tcp" --add-port="$stun/udp"
  elif command -v iptables > /dev/null && iptables -S INPUT 2>/dev/null | grep -Eq '^-P INPUT (DROP|REJECT)|-j (DROP|REJECT)'; then
    local rule
    for rule in "-p tcp --dport $port" "-p udp --dport $stun"; do
      echo "ExecStartPre=+-/bin/sh -c 'iptables -C INPUT $rule -j ACCEPT 2>/dev/null || iptables -I INPUT $rule -j ACCEPT'"
    done
  fi
}

main() {
  [ "$(id -u)" -eq 0 ] || fail "请用 root 运行（sudo bash） / Run this as root (sudo bash)"
  command -v systemctl > /dev/null && [ -d /run/systemd/system ] || fail "需要用 systemd 的 Linux / This needs Linux with systemd"
  local arch host port="${2:-8445}" stun="${3:-3479}" from="${ORZEN_RELAY_FROM:-https://github.com/aha-duoduoduo/OrZen/releases/latest/download}"
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) fail "没有 $(uname -m) 的中继程序 / There is no relay for $(uname -m)" ;;
  esac
  host="${1:-$(public_address)}"
  [ -n "$host" ] || fail "查不到这台服务器的公网 IP，请写在命令后面：bash -s -- <IP> / This server's public IP was not found; give it: bash -s -- <IP>"

  local work; work="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$work'" EXIT
  curl -fL --retry 3 -sS -o "$work/relay.tar.gz" "$from/OrZen-Relay-linux-$arch.tar.gz" || fail "中继程序没有下载下来 / The relay did not download"
  tar -xzf "$work/relay.tar.gz" -C "$work"
  install -D -m 755 "$work/derper" /usr/local/bin/orzen-relay
  install -D -m 644 "$work/LICENSES.txt" /usr/local/share/doc/orzen-relay/LICENSES.txt

  cat > /etc/systemd/system/orzen-relay.service <<UNIT
[Unit]
Description=OrZen relay
After=network-online.target
Wants=network-online.target

[Service]
$(open_ports "$port" "$stun")
ExecStart=/usr/local/bin/orzen-relay -a :$port -http-port -1 -stun-port $stun --certmode manual --certdir /var/lib/orzen-relay/certs --hostname $host -c /var/lib/orzen-relay/derper.key
DynamicUser=yes
StateDirectory=orzen-relay
StateDirectoryMode=0700
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable -q orzen-relay
  systemctl restart orzen-relay

  # It answers once it runs; the fingerprint is in what this start wrote, not an earlier one.
  local cert="" ready="" run
  for _ in $(seq 1 20); do
    sleep 0.5
    curl -fsk --max-time 2 -o /dev/null "https://127.0.0.1:$port/derp/probe" || continue
    run="$(systemctl show -p InvocationID --value orzen-relay)"
    cert="$(journalctl "_SYSTEMD_INVOCATION_ID=$run" --no-pager 2>/dev/null | grep -o 'sha256-raw:[0-9a-f]*' | tail -1 || true)"
    ready=1
    if [ -n "$cert" ] || ! [[ "$host" =~ ^[0-9.]+$ ]]; then break; fi
  done
  if [ -z "$ready" ] || { [ -z "$cert" ] && [[ "$host" =~ ^[0-9.]+$ ]]; }; then
    journalctl -u orzen-relay -n 15 --no-pager >&2 || true
    fail "中继没有启动，原因见上面 / The relay did not start; see above"
  fi

  echo
  echo "中继已启动。云服务商的防火墙（安全组）也要放行 TCP $port 和 UDP $stun。"
  echo "The relay is running. Allow TCP $port and UDP $stun in your provider's firewall too."
  echo
  echo "把下面这一行填进 OrZen 的“自己的中继” / Put this line in OrZen's Custom Relay:"
  echo
  echo "$host:$port?${cert:+cert=$cert&}stun=$stun"
}

main "$@"
