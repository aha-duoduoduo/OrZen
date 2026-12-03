#!/bin/bash
# Installs this Host as the systemd user service orzen-host on Linux (a VPS), replacing the
# running one. systemd runs the launcher (launcher/launcher.ts) and the launcher runs the Host
# from runtime/versions/<version>/, a copy staged from this repository, so later edits in the
# repository do not change the running Host. While in use the Host updates itself from this
# repository (host.update, ORZEN_UPDATE_SOURCE); this script is for the launcher itself, and it
# stops the Host. See docs/host-updates.md. Settings are in ~/.config/orzen-host/env; the owner
# token is made once in ~/.config/orzen-host/token, readable only by this user.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
# Run from the repository, the Host updates from it; run from a copy or a staged version, it has no
# source of its own and updates from the machine that has one, over the machine connections.
SOURCE_LINE=""
[ -d "$HOST_DIR/../.git" ] && SOURCE_LINE="Environment=ORZEN_UPDATE_SOURCE=$HOST_DIR"
# ORZEN_SERVICE installs a second Host beside the one in use, with its own folders, as a test does.
NAME="${ORZEN_SERVICE:-orzen-host}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/$NAME"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/$NAME"
ROOT="$DATA_DIR/runtime"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
NODE_BIN="$(command -v node || true)"

if [[ -z "$NODE_BIN" ]]; then
  echo "需要 Node.js 22.18 或更新版本" >&2
  exit 69
fi
if [[ "$("$NODE_BIN" -p 'const [a, b] = process.versions.node.split(".").map(Number); a > 22 || (a === 22 && b >= 18)')" != "true" ]]; then
  echo "需要 Node.js 22.18 或更新版本，当前为 $("$NODE_BIN" --version)" >&2
  exit 69
fi
NODE=("$NODE_BIN" --disable-warning=ExperimentalWarning)

# Copies the Host, installs its dependencies in the copy and checks that it loads, while the
# running Host goes on.
mkdir -p "$ROOT"
VERSION="$("${NODE[@]}" "$HOST_DIR/scripts/stage-runtime.ts" --source "$HOST_DIR" --root "$ROOT")"

mkdir -p "$CONFIG_DIR" "$UNIT_DIR"
if [[ ! -f "$CONFIG_DIR/env" ]]; then
  (umask 077 && cat > "$CONFIG_DIR/env" <<'SETTINGS'
# A VPS is on the public internet and the Host's connection is not encrypted: this machine only,
# reached through the tunnel or an SSH forward.
ORZEN_BIND_ADDRESS=127.0.0.1
# ORZEN_PORT, by default the identity's (Config/identity.xcconfig)
# Addresses devices are told to try, in order, besides the tunnel's:
# ORZEN_ROUTES=ws://vps.example.net:<port>
# ORZEN_HOST_NAME=VPS
SETTINGS
  )
fi

cat > "$UNIT_DIR/$NAME.service" <<UNIT
[Unit]
Description=OrZen Host
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$CONFIG_DIR/env
Environment=ORZEN_NODE_BIN=$NODE_BIN
Environment=ORZEN_TOKEN_FILE=$CONFIG_DIR/token
# The Host's own folder goes with the service's name: a second Host beside the first keeps its own
# database and tunnel key (for orzen-host it is the default anyway).
Environment=ORZEN_DATA_DIR=$DATA_DIR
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
WantedBy=default.target
UNIT

systemctl --user stop "$NAME.service" 2>/dev/null || true
mkdir -p "$ROOT/launcher"
cp "$ROOT/versions/$VERSION/launcher/launcher.ts" "$ROOT/launcher/launcher.ts"
# The version's own copy installs it: the one in $ROOT/launcher may not load yet (see launcher.ts).
"${NODE[@]}" "$ROOT/versions/$VERSION/launcher/launcher.ts" --root "$ROOT" --install "$VERSION"

# Without lingering, user services stop when the last session of this user ends.
loginctl enable-linger "$(id -un)" 2>/dev/null || echo "提示：无法开启 linger，退出登录后 Host 会停止；可用 sudo loginctl enable-linger $(id -un)" >&2
systemctl --user daemon-reload
systemctl --user enable "$NAME.service" >/dev/null
systemctl --user restart "$NAME.service"

echo "OrZen Host 已安装并启动（版本 $VERSION；systemctl --user status $NAME）"
echo "主令牌：$CONFIG_DIR/token；设置：$CONFIG_DIR/env"
source "$HOST_DIR/bin/identity.sh"
PORT="$(sed -n "s/^ORZEN_PORT=//p" "$CONFIG_DIR/env")"
PORT="${PORT:-$(identity ORZEN_HOST_PORT)}"
echo "只监听本机；从别的机器用 SSH 转发连接：ssh -L $PORT:127.0.0.1:$PORT <这台机器>"
