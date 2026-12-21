#!/bin/bash
# Installs this Host where no service manager runs it for this user: a Mac that is not the owner's
# own (no OrZen Host.app), or Linux without systemd, as a container whose first process is tini.
# Stages it as install-systemd.sh does, then writes start.sh beside the settings and runs it:
# start.sh starts the launcher in a session of its own unless it runs already, and says whether
# the Host's tunnel is up. Run start.sh again when the machine's processes were stopped (a cloud
# machine that slept); the launcher starts the Host again whenever it exits, and updates it.
# Settings are in ~/.config/orzen-host/env; the owner token is made once beside them. A Mac's bash
# is 3.2.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NAME="${ORZEN_SERVICE:-orzen-host}"
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/$NAME"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/$NAME"
ROOT="$DATA_DIR/runtime"
NODE_BIN="$(command -v node || true)"

if [ -z "$NODE_BIN" ]; then
  echo "需要 Node.js 22.18 或更新版本" >&2
  exit 69
fi
if [ "$("$NODE_BIN" -p 'const [a, b] = process.versions.node.split(".").map(Number); a > 22 || (a === 22 && b >= 18)')" != "true" ]; then
  echo "需要 Node.js 22.18 或更新版本，当前为 $("$NODE_BIN" --version)" >&2
  exit 69
fi

mkdir -p "$ROOT" "$CONFIG_DIR"
VERSION="$("$NODE_BIN" --disable-warning=ExperimentalWarning "$HOST_DIR/scripts/stage-runtime.ts" --source "$HOST_DIR" --root "$ROOT")"
if [ ! -f "$CONFIG_DIR/env" ]; then
  (umask 077 && cat > "$CONFIG_DIR/env" <<'SETTINGS'
# This machine only, reached through the tunnel.
ORZEN_BIND_ADDRESS=127.0.0.1
# ORZEN_HOST_NAME=…
SETTINGS
  )
fi

PID_FILE="$DATA_DIR/launcher.pid"
# What a process runs: a container may have no ps.
command_of() { if [ -r "/proc/$1/cmdline" ]; then tr '\0' ' ' < "/proc/$1/cmdline"; else ps -p "$1" -o command=; fi; }
# A Host installed before: its launcher stops it (giving it up to 60 s to end its turns) before the
# new launcher is put in place.
if [ -f "$PID_FILE" ]; then
  OLD="$(cat "$PID_FILE")"
  if kill -0 "$OLD" 2>/dev/null && command_of "$OLD" | grep -qF "launcher/launcher.ts --root $ROOT"; then
    kill -TERM "$OLD"
    for _ in $(seq 90); do kill -0 "$OLD" 2>/dev/null || break; sleep 1; done
  fi
  rm -f "$PID_FILE"
fi
mkdir -p "$ROOT/launcher"
cp "$ROOT/versions/$VERSION/launcher/launcher.ts" "$ROOT/launcher/launcher.ts"
"$NODE_BIN" --disable-warning=ExperimentalWarning "$ROOT/versions/$VERSION/launcher/launcher.ts" --root "$ROOT" --install "$VERSION"

q() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
(umask 077 && cat > "$CONFIG_DIR/start.sh" <<START
#!/bin/bash
# Starts OrZen Host unless it runs (install-detached.sh wrote this), then says whether it is
# connected and its name. Run it after this machine's processes were stopped.
set -euo pipefail
NODE_BIN=$(q "$NODE_BIN")
ROOT=$(q "$ROOT")
CONFIG_DIR=$(q "$CONFIG_DIR")
DATA_DIR=$(q "$DATA_DIR")
PID_FILE="\$DATA_DIR/launcher.pid"
command_of() { if [ -r "/proc/\$1/cmdline" ]; then tr '\\0' ' ' < "/proc/\$1/cmdline"; else ps -p "\$1" -o command=; fi; }
running() {
  [ -f "\$PID_FILE" ] || return 1
  local pid
  pid="\$(cat "\$PID_FILE")"
  kill -0 "\$pid" 2>/dev/null && command_of "\$pid" | grep -qF "launcher/launcher.ts --root \$ROOT"
}
# The settings as systemd's EnvironmentFile reads them: KEY=value to the end of the line.
while IFS= read -r line || [ -n "\$line" ]; do
  case "\$line" in ''|'#'*) continue ;; *=*) export "\${line%%=*}=\${line#*=}" ;; esac
done < "\$CONFIG_DIR/env"
# One run at a time: two at once (an agent trying again) each found none running and started
# one. A lock left by a run whose processes were stopped (the machine slept) is taken over once
# its process is gone or after a minute.
LOCK="\$DATA_DIR/start.lock"
until mkdir "\$LOCK" 2>/dev/null; do
  holder= since=
  read -r holder since 2>/dev/null < "\$LOCK/owner" || true
  if [ -n "\$since" ] && { ! kill -0 "\$holder" 2>/dev/null || [ \$(( \$(date +%s) - since )) -gt 60 ]; }; then rm -rf "\$LOCK"; continue; fi
  sleep 1
done
echo "\$\$ \$(date +%s)" > "\$LOCK/owner"
trap 'rm -rf "\$LOCK"' EXIT
if ! running; then
  mkdir -p "\$DATA_DIR/logs"
  cd "\$ROOT"
  # Node starts it in a session of its own (setsid), which a Mac has no program for: what ran this
  # script may end its process group when it returns.
  ORZEN_NODE_BIN="\$NODE_BIN" ORZEN_TOKEN_FILE="\$CONFIG_DIR/token" ORZEN_DATA_DIR="\$DATA_DIR" "\$NODE_BIN" -e '
    const { spawn } = require("node:child_process");
    const { openSync, writeFileSync } = require("node:fs");
    const [log, pidFile, program, ...args] = process.argv.slice(1);
    const out = openSync(log, "a");
    const child = spawn(program, args, { detached: true, stdio: ["ignore", out, out] });
    writeFileSync(pidFile, String(child.pid));
    child.unref();
  ' -- "\$DATA_DIR/logs/host.log" "\$PID_FILE" "\$NODE_BIN" --disable-warning=ExperimentalWarning "\$ROOT/launcher/launcher.ts" --root "\$ROOT"
fi
rm -rf "\$LOCK"
trap - EXIT
VERSION="\$("\$NODE_BIN" -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).current' "\$ROOT/state.json")"
if [ -z "\${ORZEN_PORT:-}" ]; then
  source "\$ROOT/versions/\$VERSION/bin/identity.sh"
  ORZEN_PORT="\$(identity ORZEN_HOST_PORT)"
fi
exec "\$NODE_BIN" --disable-warning=ExperimentalWarning "\$ROOT/versions/\$VERSION/scripts/install-join.ts" --check --port="\$ORZEN_PORT" --token-file="\$CONFIG_DIR/token"
START
)
chmod 700 "$CONFIG_DIR/start.sh"
# The install's own report follows; it waits for the Host itself.
bash "$CONFIG_DIR/start.sh" >/dev/null || true
echo "OrZen Host 已安装并启动（版本 ${VERSION}；重新启动：bash $CONFIG_DIR/start.sh；日志：$DATA_DIR/logs/host.log）"
