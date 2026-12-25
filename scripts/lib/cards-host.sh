# The temporary Host and the test copy behind the scripts that look at the Mac's cards
# (mac-cards-check.sh, mac-cards-motion.sh): a Host on the stand-in Pi with nothing of this Mac's,
# its chats, subagents and side questions asked for by the script, and the test copy opened on one of
# them without being brought forward. Sourced after lib/checks.sh; both go at the end, and the test
# copy's look and selection are put back as they were. ORZEN_CARDS_DATA=<folder> keeps the Host's data
# there, so a script run again finds the chat it made (`kept_chat`).
port=23998
data="${ORZEN_CARDS_DATA:-$(mktemp -d "${TMPDIR:-/tmp}/orzen-cards.XXXXXX")}"
tools="$root/build/cards-shots"
mkdir -p "$tools"
link_from_main Host/node_modules
for source in mac-stage mac-window mac-scroll; do
  tool="$tools/$(basename "$source" | sed 's/^mac-//')"
  [ "$tool" -nt "$root/scripts/$source.swift" ] || swiftc -suppress-warnings -O -o "$tool" "$root/scripts/$source.swift"
done
look_before="$(defaults read "$test_id" orzen.appearance 2>/dev/null || true)"
host_pid=""
finish() {
  "$root/scripts/dev-app.sh" --quit > /dev/null 2>&1 || true
  [ -n "$host_pid" ] && kill "$host_pid" 2>/dev/null || true
  if [ -n "$look_before" ]; then defaults write "$test_id" orzen.appearance "$look_before"; else defaults delete "$test_id" orzen.appearance 2>/dev/null || true; fi
  defaults delete "$test_id" orzen.selection 2>/dev/null || true
  [ -n "${ORZEN_CARDS_DATA:-}" ] || rm -rf "$data"
}
trap finish EXIT

mkdir -p "$data/projects/.chats"
printf '#!/bin/sh\nexec node --disable-warning=ExperimentalWarning "%s/Host/test/fake-pi.ts" "$@"\n' "$root" > "$data/pi"
chmod +x "$data/pi"
start_host() {
  (cd "$root/Host" && ORZEN_TOKEN=test ORZEN_DATA_DIR="$data/host" ORZEN_CHAT_ROOT="$data/projects/.chats" ORZEN_DEFAULT_CWD="$data/projects" \
    ORZEN_HOST_NAME="卡片测试机" ORZEN_PORT=$port ORZEN_PI_PATH="$data/pi" ORZEN_ONLY_AGENTS=pi \
    ORZEN_DISABLED_EXTENSIONS="webhooks,relay,ucu,keep-awake,automation,import,handoff,limits,usage,tunnel,titles" \
    exec node --disable-warning=ExperimentalWarning src/main.ts > "$data/host.log" 2>&1) &
  host_pid=$!
  for _ in $(seq 1 300); do curl -sf "http://127.0.0.1:$port/healthz" > /dev/null && break; sleep 0.2; done
}
start_host

call() { ORZEN_PORT=$port ORZEN_TOKEN=test node "$root/scripts/host-call.mjs" "$@"; }
new_id() { python3 -c 'import json,sys; print(json.load(sys.stdin)["conversationId"])'; }
kept_chat() { cat "$data/chat" 2>/dev/null; }
new_chat() {
  local id
  id=$(call "[\"message.send\", {\"requestId\": \"$1\", \"create\": {\"agent\": \"pi\", \"model\": \"deepseek/deepseek-flash\", \"kind\": \"chat\"}, \"text\": \"这是$1\"}]" | new_id)
  call "[\"conversation.update\", {\"id\": \"$id\", \"title\": \"$1\"}]" > /dev/null
  echo "$id"
}
new_subagent() { call "[\"delegate.start\", {\"parentId\": \"$1\", \"title\": \"$2\", \"prompt\": \"$3\", \"agent\": \"pi\"}]" > /dev/null; }
new_side_question() {
  local id
  id=$(call "[\"aside.ask\", {\"conversationId\": \"$1\", \"text\": \"$2\", \"context\": false, \"requestId\": \"$2\"}]" | new_id)
  call "[\"conversation.update\", {\"id\": \"$id\", \"title\": \"$2\"}]" > /dev/null
}

open_copy() {
  local chat="$1" look="$2" perf=""; shift 2
  [ "${1:-}" = "--perf" ] && { perf=--perf; shift; }
  defaults write "$test_id" orzen.appearance "$look"
  defaults write "$test_id" orzen.selection -data "$(printf '{"conversation":{"id":"%s","host":"local"}}' "$chat" | xxd -p | tr -d '\n')"
  # On a screen of its own: under someone's full-screen app the window is on another desktop, where
  # accessibility finds nothing and nothing is composited. ORZEN_WINDOW="width height" for a size.
  # The space in front keeps a place left of the main screen, -1080, from being read as an option.
  local room; room=$("$tools/stage" room ${ORZEN_WINDOW:-1440 900})
  [ -z "$room" ] || set -- "$@" "-NSWindow Frame main" " $room 0 0 0 0"
  "$root/scripts/dev-app.sh" $perf -ApplePersistenceIgnoreState YES -orzen.firstLaunchDone YES -OrZenLocalHost "ws://127.0.0.1:$port/v2/socket" "$@" > /dev/null || { echo "测试副本没有编过或打开" >&2; exit 1; }
  pid="" window=""
  for _ in $(seq 1 40); do
    pid=$(ps -axo pid=,comm= | awk -v app="$root/DerivedData.noindex/dev/Build/Products/Release/OrZen.app/Contents/MacOS/OrZen" '$2 == app { print $1 }')
    [ -n "$pid" ] && break
    sleep 0.25
  done
  [ -n "$pid" ] || { echo "测试副本没有打开" >&2; exit 1; }
  for _ in $(seq 1 240); do
    window=$("$tools/stage" windows "$pid" 2>/dev/null | sort -k4 -n -r | awk 'NR == 1 { print $1 }')
    [ -n "$window" ] && break
    sleep 0.25
  done
  [ -n "$window" ] || { echo "测试副本没有窗口" >&2; exit 1; }
  sleep 2
}
press() { "$tools/stage" press "$pid" "$1"; }
shot() { "$tools/window" shot "$window" "$1"; }
