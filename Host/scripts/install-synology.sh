#!/bin/bash
# Installs this Host as the system service orzen-host on a Synology NAS, replacing the running
# one. DSM has no systemd user services and little room on its system partition, so everything
# lives on the volume under <runtime>/orzen-host, and the Host's home is <runtime>/home, where
# npm, the agents and what they write go too. The rest works as on a VPS (install-systemd.sh):
# systemd runs the launcher, the launcher runs a staged version, and the Host updates itself from
# this repository (host.update, ORZEN_UPDATE_SOURCE). Run it as root; on the first install name
# the address to listen on, usually the NAS's own on the LAN:
#   ORZEN_BIND_ADDRESS=192.168.1.20 ORZEN_NODE_BIN=/volume1/@root-runtime/node/bin/node install-synology.sh
# Settings are in <runtime>/orzen-host/config/env; the owner token is made once beside them.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# Run from the repository, the Host updates from it; run from a copy or a staged version, it has no
# source of its own and updates from the machine that has one, over the machine connections.
SOURCE_LINE=""
[ -d "$HOST_DIR/../.git" ] && SOURCE_LINE="Environment=ORZEN_UPDATE_SOURCE=$HOST_DIR"
NAME="orzen-host"
RUNTIME="${ORZEN_SYNOLOGY_RUNTIME:-/volume1/@root-runtime}"
DATA_DIR="$RUNTIME/$NAME"
CONFIG_DIR="$DATA_DIR/config"
ROOT="$DATA_DIR/runtime"
NODE_BIN="${ORZEN_NODE_BIN:-$RUNTIME/node/bin/node}"

if [[ ! -x "$NODE_BIN" ]]; then
  echo "需要 Node.js 22.18 或更新版本，没有找到 $NODE_BIN" >&2
  exit 69
fi
if [[ "$("$NODE_BIN" -p 'const [a, b] = process.versions.node.split(".").map(Number); a > 22 || (a === 22 && b >= 18)')" != "true" ]]; then
  echo "需要 Node.js 22.18 或更新版本，当前为 $("$NODE_BIN" --version)" >&2
  exit 69
fi
NODE=("$NODE_BIN" --disable-warning=ExperimentalWarning)

# /tmp is small and noexec on DSM, and npm's cache follows the home.
export HOME="$RUNTIME/home" TMPDIR="$RUNTIME/tmp" ORZEN_DATA_DIR="$DATA_DIR"
mkdir -p "$HOME" "$TMPDIR" "$ROOT" "$CONFIG_DIR"
chmod 700 "$DATA_DIR" "$CONFIG_DIR"

if [[ ! -f "$CONFIG_DIR/env" ]]; then
  ADDRESS="${ORZEN_BIND_ADDRESS:?第一次安装要用 ORZEN_BIND_ADDRESS 指定监听地址}"
  (umask 077 && cat > "$CONFIG_DIR/env" <<SETTINGS
ORZEN_BIND_ADDRESS=$ADDRESS
ORZEN_PORT=8765
ORZEN_ROUTES=ws://$ADDRESS:8765
ORZEN_HOST_NAME=DSM
ORZEN_DEFAULT_CWD=/volume1
SETTINGS
  )
fi

# Copies the Host, installs its dependencies in the copy and checks that it loads, while the
# running Host goes on.
VERSION="$("${NODE[@]}" "$HOST_DIR/scripts/stage-runtime.ts" --source "$HOST_DIR" --root "$ROOT")"

cat > "/etc/systemd/system/$NAME.service" <<UNIT
[Unit]
Description=OrZen Host
Wants=network-online.target
After=network-online.target pkg-volume.target
RequiresMountsFor=$RUNTIME

[Service]
Type=simple
User=root
EnvironmentFile=$CONFIG_DIR/env
Environment=HOME=$HOME
Environment=SHELL=/bin/ash
Environment=TMPDIR=$TMPDIR
Environment=ORZEN_DATA_DIR=$DATA_DIR
Environment=ORZEN_NODE_BIN=$NODE_BIN
Environment=ORZEN_TOKEN_FILE=$CONFIG_DIR/token
$SOURCE_LINE
WorkingDirectory=$ROOT
ExecStart=$NODE_BIN --disable-warning=ExperimentalWarning $ROOT/launcher/launcher.ts --root $ROOT
Restart=always
RestartSec=5
# The launcher passes the stop to the Host, which ends its running turns and agent processes
# itself; the launcher gives it 60 s.
KillMode=mixed
TimeoutStopSec=90

[Install]
WantedBy=multi-user.target
UNIT

systemctl stop "$NAME.service" 2>/dev/null || true
mkdir -p "$ROOT/launcher"
cp "$ROOT/versions/$VERSION/launcher/launcher.ts" "$ROOT/launcher/launcher.ts"
# The version's own copy installs it: the one in $ROOT/launcher may not load yet (see launcher.ts).
"${NODE[@]}" "$ROOT/versions/$VERSION/launcher/launcher.ts" --root "$ROOT" --install "$VERSION"

systemctl daemon-reload
systemctl enable "$NAME.service" >/dev/null
systemctl restart "$NAME.service"

echo "OrZen Host 已安装并启动（版本 $VERSION；systemctl status $NAME）"
echo "主令牌：$CONFIG_DIR/token；设置：$CONFIG_DIR/env"
