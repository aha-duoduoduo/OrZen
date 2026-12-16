#!/bin/bash
# How smoothly the conversation slides over as the Mac's cards are shown and put away, in the
# background (no pointer, no window moved or brought forward): a temporary Host with a long
# conversation and many subagents, and the test copy, as optimized as the installed one, showing its
# cards and putting them away by itself (-OrZenMotionCards) while its window is recorded at 60 frames a
# second. Prints how long the main thread was held each time, and how far the text had gone the first
# time it could be drawn: in one jump, or from where it was.
#   scripts/mac-cards-motion.sh <folder> [times, 4] [turns, 150] [subagents, 16]
# writes motion.mp4 and passes.jsonl (the probe's record). ORZEN_CARDS_DATA=<folder> keeps the made
# conversation for the next run.
set -euo pipefail
source "$(dirname "$0")/lib/checks.sh"
[ $# -ge 1 ] || { echo "用法：scripts/mac-cards-motion.sh <目录> [次数] [轮数] [子代理数]" >&2; exit 64; }
out="$(mkdir -p "$1" && cd "$1" && pwd)"
times="${2:-4}" turns="${3:-150}" subagents="${4:-16}"
source "$root/scripts/lib/cards-host.sh"

if ! chat=$(kept_chat); then
  chat=$(new_chat 卡片测试)
  ORZEN_PORT=$port ORZEN_TOKEN=test node "$root/scripts/seed-turns.mjs" "$chat" "$turns"
  for number in $(seq 1 "$subagents"); do new_subagent "$chat" "第 $number 个任务" "表格回答 一次说完 第 $number 个"; done
  new_side_question "$chat" 第一个旁问
  echo "$chat" > "$data/chat"
  sleep 3
fi

rm -f "$out/passes.jsonl" "$out/passes.jsonl.go"
open_copy "$chat" "${ORZEN_APPEARANCE:-dark}" --perf -OrZenMotionProbe "$out/passes.jsonl" -OrZenMotionStay YES -OrZenMotionCards "$times"
sleep 6
"$tools/window" record "$window" "$(python3 -c "print($times * 5 + 1)")" "$out/motion.mp4" 60 &
recording=$!
sleep 2
[ -z "${ORZEN_CARDS_SAMPLE:-}" ] || { sample "$pid" "$((times * 5))" 1 -file "$out/sample.txt" > /dev/null 2>&1 & sleep 2; }
touch "$out/passes.jsonl.go"
wait "$recording" || true
# The probe writes its record as it quits the copy.
for _ in $(seq 1 120); do [ -s "$out/passes.jsonl" ] && break; sleep 0.25; done
rm -f "$out/passes.jsonl.go"
python3 -I "$root/scripts/lib/cards-motion.py" "$out"
