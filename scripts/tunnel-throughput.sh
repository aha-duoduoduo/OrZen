#!/bin/bash
# How fast the tunnel carries a big download over a link filled to its limit, against plain TCP over
# the same link. Two Linux containers (Docker): the Host's side serves through orzen-tunnel, the
# app's side downloads through its forward; between them 40 Mbit/s with a short queue and 40 ms
# there and back, the way a router or a phone's network drops packets when a picture or a video
# fills it. Run it when Tailcat or Tailscale moves: with RACK loss recovery on, the tunnel got a
# fifth of plain TCP here (docs/connection.md, 2026-12-25). Exit code 1 when its median is under
# 60% of plain TCP's.
#   scripts/tunnel-throughput.sh [rounds, 3]
# The relay is only for meeting: ORZEN_TUNNEL_RELAY=host[:port][?cert=…] or the nearest public one.
source "$(dirname "$0")/lib/checks.sh"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH" GOTOOLCHAIN=auto GOFLAGS=-trimpath
rounds="${1:-3}" megabytes=40 image=orzen-tunnel-netem
docker info > /dev/null 2>&1 || { echo "Docker 没有在运行" >&2; exit 69; }
new_log tunnel-throughput
work="$(mktemp -d)" net="orzen-throughput-$$" server="orzen-throughput-$$-host" app="orzen-throughput-$$-app"
trap 'docker rm -f "$server" "$app" > /dev/null 2>&1; docker network rm "$net" > /dev/null 2>&1; rm -rf "$work"' EXIT
arch=$(docker info --format '{{.Architecture}}' | sed 's/x86_64/amd64/;s/aarch64/arm64/')
(cd "$root/Tunnel" && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -o "$work/orzen-tunnel" ./cmd/orzen-tunnel \
  && CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -o "$work/bench" ./cmd/throughput-bench) > "$log" 2>&1 \
  || { echo "构建失败：$(tail -3 "$log")" >&2; exit 1; }
docker image inspect "$image" > /dev/null 2>&1 || printf 'FROM debian:trixie-slim\nRUN apt-get update -qq && apt-get install -y -qq iproute2 ca-certificates > /dev/null && rm -rf /var/lib/apt/lists/*\n' \
  | docker build -q -t "$image" - >> "$log" 2>&1 || { echo "测试镜像没有建好：$log" >&2; exit 1; }

cat > "$work/host.sh" <<EOF
cd /w
./bench source 0.0.0.0:9000 $megabytes &
./orzen-tunnel serve --dir /tmp/key --target 127.0.0.1:9000 ${ORZEN_TUNNEL_RELAY:+--relay "$ORZEN_TUNNEL_RELAY"} > /w/serving 2>/dev/null &
until grep -q address /w/serving; do sleep 0.2; done
tc qdisc add dev eth0 root netem delay 20ms rate 40mbit limit 30 || exit 1
touch /w/ready
sleep infinity
EOF
cat > "$work/app.sh" <<EOF
cd /w
tc qdisc add dev eth0 root netem delay 20ms || { echo "no netem"; exit 1; }
address=\$(sed -n 's/.*"address":"\([^"]*\)".*/\1/p' /w/serving)
for round in \$(seq $rounds); do
  printf 'plain %s ' \$round; timeout 300 ./bench fetch host:9000 $megabytes || echo failed
  rm -f /tmp/forward
  ./orzen-tunnel forward --address "\$address" > /tmp/forward 2>/dev/null &
  pid=\$!
  for _ in \$(seq 100); do grep -q port /tmp/forward 2>/dev/null && break; sleep 0.2; done
  port=\$(sed -n 's/.*"port":\([0-9]*\).*/\1/p' /tmp/forward | head -1)
  timeout 60 ./bench fetch 127.0.0.1:\$port 1 > /dev/null
  printf 'tunnel %s ' \$round; timeout 300 ./bench fetch 127.0.0.1:\$port $megabytes || echo failed
  printf 'path %s %s\n' \$round "\$(grep -o '"path":"[a-z]*"' /tmp/forward | tail -1 | cut -d'"' -f4)"
  kill \$pid; wait \$pid 2>/dev/null
done
EOF
docker network create "$net" > /dev/null
docker run -d --name "$server" --network "$net" --network-alias host --cap-add NET_ADMIN -v "$work":/w "$image" sh /w/host.sh > /dev/null
for _ in $(seq 150); do [ -f "$work/ready" ] && break; sleep 0.2; done
[ -f "$work/ready" ] || { echo "Host 一侧的隧道没有起来" >&2; exit 1; }
docker run --rm --name "$app" --network "$net" --cap-add NET_ADMIN -v "$work":/w "$image" sh /w/app.sh > "$work/results" 2>&1 || true
cat "$work/results" >> "$log"

status=0
python3 - "$work/results" "$rounds" <<'PY' || status=$?
import re, statistics, sys
rows = open(sys.argv[1]).read().splitlines()
speed = {kind: [float(m.group(1)) for line in rows if line.startswith(kind) and (m := re.search(r'([\d.]+) Mbit/s', line))] for kind in ('plain', 'tunnel')}
paths = [line.split()[2] for line in rows if line.startswith('path') and len(line.split()) > 2]
rounds = int(sys.argv[2])
if len(speed['plain']) != rounds or len(speed['tunnel']) != rounds or paths != ['direct'] * rounds:
    print(f'要 {rounds} 次都完成、隧道都是直连，实际：', *rows, sep='\n  '); sys.exit(1)
plain, tunnel = statistics.median(speed['plain']), statistics.median(speed['tunnel'])
print(f"塞满的 40 Mbit/s 链路上下载 40 MB：系统 TCP {plain:.1f} Mbit/s，隧道 {tunnel:.1f} Mbit/s（中位数，各 {len(speed['tunnel'])} 次；隧道路径 {'、'.join(paths)}）")
sys.exit(0 if tunnel >= 0.6 * plain else 1)
PY
finish "$log"
exit "$status"
