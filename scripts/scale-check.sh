#!/bin/bash
# Whether a long conversation is as quick as a short one (docs/app-architecture.md): the app, built as
# it is installed, opens made-up conversations of 500, 10 000 and 100 000 items on a Host of its own, and
# one whose last turn has 5000 steps, and measures itself in each (OrZenShared/Transcript/ScaleProbe.swift):
# opening, scrolling, going to the middle and the top, finding words, sending, an answer arriving,
# unfolding a turn, leaving and coming back, memory and what was downloaded. Prints the table and what
# grows with the length; each line of results.json is a conversation's.
#   scripts/scale-check.sh [--answers] <folder>
# --answers: only how evenly answers arrive (slowly, fast, in bursts), three minutes.
# ORZEN_FRAME_RATE=30: what moves is drawn so often a second, to see it goes as fast at any rate.
# ORZEN_SCALE_DIAGRAMS=1: one turn in ten answers with Mermaid diagrams (scripts/lib/diagram-answers.json).
# ORZEN_SCALE_ITEMS="500 10000": only those lengths. ORZEN_SCALE_KEEP=<folder>: the Host keeps its
# data there, and a run again finds the conversations it made.
set -euo pipefail
cd "$(dirname "$0")/.."
answers=""; [ "${1:-}" != --answers ] || { answers=only; export ORZEN_SCALE_ANSWERS=1; shift; }
[ $# = 1 ] || { echo "用法：scripts/scale-check.sh [--answers] <目录>" >&2; exit 64; }
mkdir -p "$1"; folder="$(cd "$1" && pwd)"
results="$folder/results.json"; rm -f "$results" "$folder"/answers-*.txt
source scripts/lib/checks.sh
source scripts/lib/scale-world.sh
export ORZEN_PORT=23996 ORZEN_TOKEN=test
[ -z "${ORZEN_SCALE_DIAGRAMS:-}" ] || export ORZEN_SEED_DIAGRAMS=1 ORZEN_PI_ANSWERS="$root/scripts/lib/diagram-answers.json"
data="${ORZEN_SCALE_KEEP:-$(mktemp -d "${TMPDIR:-/tmp}/orzen-scale.XXXXXX")}"
link_from_main Host/node_modules
mkdir -p "$data/projects/.chats"
printf '#!/bin/sh\nexec node --disable-warning=ExperimentalWarning "%s/Host/test/fake-pi.ts" "$@"\n' "$root" > "$data/pi"; chmod +x "$data/pi"
host_pid=""
start_again() {
  (cd Host && ORZEN_DATA_DIR="$data/host" ORZEN_CHAT_ROOT="$data/projects/.chats" ORZEN_DEFAULT_CWD="$data/projects" ORZEN_HOST_NAME="长对话测试机" \
    ORZEN_PI_PATH="$data/pi" ORZEN_ONLY_AGENTS=pi ORZEN_PARENT_PID=$$ ORZEN_DISABLED_EXTENSIONS="webhooks,relay,ucu,keep-awake,automation,import,handoff,checkpoints,limits,usage,tunnel,titles" \
    exec node --disable-warning=ExperimentalWarning src/main.ts) >> "$data/host.log" 2>&1 &
  host_pid=$!
  for _ in $(seq 1 300); do curl -sf "http://127.0.0.1:$ORZEN_PORT/healthz" > /dev/null && return 0; sleep 0.2; done
  echo "测试主机没有起来，见 $data/host.log" >&2; exit 1
}
trap 'scripts/dev-app.sh --quit > /dev/null 2>&1 || true; kill "$host_pid" ${logger:+"$logger"} 2> /dev/null || true; [ -n "${ORZEN_SCALE_KEEP:-}" ] || rm -rf "${data:?}"' EXIT
start_again
read -ra _asked <<< "${ORZEN_SCALE_ITEMS:-500 10000 100000}"
asked="${_asked[*]}"
world="$data/ids-$([ -n "$answers" ] && echo answers || echo "${asked// /-}")"
if [ -f "$world" ]; then scale_ids=$(cat "$world"); else scale_world; echo "$scale_ids" > "$world"; fi
follow_log "$test_id" env
scripts/dev-app.sh --fresh --perf -OrZenLocalHost "ws://127.0.0.1:$ORZEN_PORT/v2/socket" -OrZenScaleProbe "$results" -OrZenScaleConversations "$scale_ids" -OrZenScaleAnswers "${answers:-all}" ${ORZEN_FRAME_RATE:+-OrZenFrameRate "$ORZEN_FRAME_RATE"}
copy="$root/DerivedData.noindex/dev/Build/Products/Release/OrZen.app/Contents/MacOS/OrZen"
pid=$(ps -axo pid=,comm= | awk -v copy="$copy" '$2 == copy { print $1 }')
measured
failed=0
[ -n "$answers" ] || python3 scripts/lib/scale-table.py "$results" "$asked" || failed=1
python3 scripts/lib/arrive-table.py "$folder" || failed=1
exit $failed
