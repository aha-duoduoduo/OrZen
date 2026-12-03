#!/bin/bash
# Installs this Host as the macOS LaunchAgent named by the app's identity (Config/identity.xcconfig,
# ORZEN_HOST_ID), replacing the running one; its data, runtime and logs are in ORZEN_HOST_FOLDER.
# launchd runs OrZen Host.app (macos/), so macOS asks for and records the agents' permissions as
# OrZen Host's; it runs node with the launcher (launcher/launcher.ts), and the launcher runs the
# Host from runtime/versions/<version>/, a copy staged from this repository, so later edits in the
# repository do not change the running Host. While in use the Host updates itself from this
# repository (host.update, ORZEN_UPDATE_SOURCE); this script is for the launcher itself, and
# it stops the Host. See docs/host-updates.md.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
source "$HOST_DIR/bin/identity.sh"
LABEL="$(identity ORZEN_HOST_ID)"
FOLDER="$(identity ORZEN_HOST_FOLDER)"
PORT="$(identity ORZEN_HOST_PORT)"
PLIST_PATH="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOME/Library/Logs/$FOLDER"
RUNTIME_PARENT="$HOME/Library/Application Support/$FOLDER"
ROOT="$RUNTIME_PARENT/runtime"
APP="$RUNTIME_PARENT/OrZen Host.app"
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
/bin/mkdir -p "$ROOT"
VERSION="$("${NODE[@]}" "$HOST_DIR/scripts/stage-runtime.ts" --source "$HOST_DIR" --root "$ROOT")"
# Built aside and moved in once the old Host has stopped, as it may be running from the old one.
NEW_APP="$(/usr/bin/mktemp -d)/OrZen Host.app"
"$HOST_DIR/macos/build-app.sh" "$NEW_APP"

if ! /usr/bin/security find-generic-password -a "$(id -un)" -s "$LABEL" -w >/dev/null 2>&1; then
  /usr/bin/security add-generic-password -a "$(id -un)" -s "$LABEL" -w "$(/usr/bin/openssl rand -hex 16)" -T /usr/bin/security >/dev/null
fi

/bin/mkdir -p "$(dirname "$PLIST_PATH")" "$LOG_DIR"
/usr/bin/plutil -create xml1 "$PLIST_PATH"
plist() { /usr/libexec/PlistBuddy -c "$1" "$PLIST_PATH"; }
plist "Add :Label string $LABEL"
plist "Add :ProgramArguments array"
plist "Add :ProgramArguments:0 string $APP/Contents/MacOS/OrZen Host"
plist "Add :ProgramArguments:1 string $NODE_BIN"
plist "Add :ProgramArguments:2 string --disable-warning=ExperimentalWarning"
plist "Add :ProgramArguments:3 string $ROOT/launcher/launcher.ts"
plist "Add :ProgramArguments:4 string --root"
plist "Add :ProgramArguments:5 string $ROOT"
plist "Add :EnvironmentVariables dict"
plist "Add :EnvironmentVariables:ORZEN_NODE_BIN string $NODE_BIN"
plist "Add :EnvironmentVariables:ORZEN_UPDATE_SOURCE string $HOST_DIR"
plist "Add :EnvironmentVariables:ORZEN_BIND_ADDRESS string 0.0.0.0"
plist "Add :EnvironmentVariables:ORZEN_DATA_DIR string $RUNTIME_PARENT"
plist "Add :EnvironmentVariables:ORZEN_PORT string $PORT"
plist "Add :EnvironmentVariables:ORZEN_DEFAULT_CWD string $HOME/Documents"
# Agent locations given to the installer are kept, e.g. ORZEN_CODEX_PATH=/usr/local/bin/codex.
for name in ORZEN_CODEX_PATH ORZEN_CLAUDE_PATH ORZEN_PI_PATH ORZEN_TMUX_PATH; do
  if [[ -n "${!name:-}" ]]; then plist "Add :EnvironmentVariables:$name string ${!name}"; fi
done
plist "Add :RunAtLoad bool true"
plist "Add :KeepAlive bool true"
# The agents the Host starts are work the user waits for, so they run at the priority they have
# in a terminal. Background put them at the lowest priority: on a busy Mac Claude Code then took
# over 40 s to start, where it takes 3 s from a terminal.
plist "Add :ProcessType string Interactive"
plist "Add :ThrottleInterval integer 5"
# The launcher gives the Host up to 60 s to end its turns; launchd would kill it after 20.
plist "Add :ExitTimeOut integer 90"
plist "Add :WorkingDirectory string $ROOT"
plist "Add :StandardOutPath string $LOG_DIR/host.log"
plist "Add :StandardErrorPath string $LOG_DIR/host.error.log"
/bin/chmod 600 "$PLIST_PATH"

/bin/launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
# The running Host first ends its turns and the agent sessions it runs; bootstrap fails while
# launchd still has its job.
for _ in {1..180}; do
  /bin/launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break
  /bin/sleep 0.5
done

/bin/rm -rf "$APP"
/bin/mv "$NEW_APP" "$APP"
/bin/rmdir "$(dirname "$NEW_APP")"
/bin/mkdir -p "$ROOT/launcher"
/bin/cp "$ROOT/versions/$VERSION/launcher/launcher.ts" "$ROOT/launcher/launcher.ts"
# The version's own copy installs it: the one in $ROOT/launcher may not load yet (see launcher.ts).
"${NODE[@]}" "$ROOT/versions/$VERSION/launcher/launcher.ts" --root "$ROOT" --install "$VERSION"

/bin/launchctl bootstrap "gui/$(id -u)" "$PLIST_PATH"
/bin/launchctl kickstart "gui/$(id -u)/$LABEL"
echo "OrZen Host 已安装（版本 $VERSION）：ws://$(/usr/sbin/scutil --get LocalHostName).local:$PORT/v2/socket"
