#!/bin/bash
# Checks the Mac's cards and takes their pictures, in the background (no pointer, no window moved or
# brought forward): a temporary Host with a chat that has subagents and two side questions, and one
# with subagents alone; the test copy goes through its cards by itself (-OrZenCardsCheck,
# OrZenMac/Cards/CardsCheck.swift), in the dark look and the light one. Fails when the cards of a deck
# are not all one size, however often they were put away and shown again; when the wrong one is in
# front as they come up (docs/subagents.md); or when tiles have shadows.
#   scripts/mac-cards-check.sh <folder>      writes <look>-<step>.png and steps-<look>.json there
# ORZEN_CARDS_LOOKS="dark" takes one look alone; ORZEN_CARDS_PERF=1 uses the optimized build, as
# mac-cards-motion.sh does, so running both builds once.
set -euo pipefail
source "$(dirname "$0")/lib/checks.sh"
[ $# -eq 1 ] || { echo "用法：scripts/mac-cards-check.sh <截图目录>" >&2; exit 64; }
out="$(mkdir -p "$1" && cd "$1" && pwd)"
source "$root/scripts/lib/cards-host.sh"

if ! chat=$(kept_chat); then
  plain=$(new_chat 没有旁问)
  chat=$(new_chat 卡片测试)
  sleep 2
  new_subagent "$plain" "核对限流文档" "查文档里关于限流的说明"
  for task in "列出限流调用点|sleep 1200 读一遍限流中间件" "补两个限流测试|补测试，提问" "上限放进设置|把每分钟上限放进设置" "核对限流文档|查文档里关于限流的说明"; do
    new_subagent "$chat" "${task%%|*}" "${task#*|}"
    sleep 1
  done
  # The second asked last lists first.
  for text in 第一个旁问 第二个旁问; do new_side_question "$chat" "$text"; sleep 2; done
  echo "$chat" > "$data/chat"
fi

failed=0
for look in ${ORZEN_CARDS_LOOKS:-dark light}; do
  rm -f "$out/at" "$out/steps.json"
  open_copy "$chat" "$look" ${ORZEN_CARDS_PERF:+--perf} -OrZenCardsCheck "$out"
  # Two minutes without a step, not for all of them: on a busy Mac one step alone takes 20 seconds.
  still=0
  while [ ! -s "$out/steps.json" ] && [ "$still" -lt 1200 ]; do
    if [ -s "$out/at" ]; then
      shot "$out/$look-$(cat "$out/at" | tr -d ' ').png"
      rm -f "$out/at"
      still=0
    fi
    still=$((still + 1))
    sleep 0.1
  done
  [ -s "$out/steps.json" ] || { echo "测试副本没有走完" >&2; exit 1; }
  mv "$out/steps.json" "$out/steps-$look.json"
  python3 -I "$root/scripts/lib/cards-check.py" "$out/steps-$look.json" || failed=1
done
echo "截图在 $out"
exit "$failed"
