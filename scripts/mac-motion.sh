#!/bin/bash
# Runs apps that support -OrZenMotionProbe in turn, round after round, and compares how long the
# main thread was busy per run loop pass and how many frames were dropped while each app resized
# its window, hid and showed the sidebar, and switched conversations:
# scripts/mac-motion.sh <rounds> <App.app>...
# ORZEN_MOTION_SCREEN=<n> puts the windows on display n (NSScreen.screens), for when the main
# display shows a full-screen app and a new window would land in a desktop no one sees.
set -euo pipefail
rounds="$1"; shift
dir="$(mktemp -d -t orzen-motion)"
trap 'rm -rf "$dir"' EXIT
for _ in $(seq "$rounds"); do
  for app in "$@"; do
    open -W -g -n "$app" --args -ApplePersistenceIgnoreState YES -OrZenMotionProbe "$dir/$(basename "$app" .app).jsonl" -OrZenMotionScreen "${ORZEN_MOTION_SCREEN:-0}"
    sleep 1
  done
done
python3 -I - "$dir" "$@" <<'EOF'
import json, os, sys

# One file per app, named after its bundle, so two builds of the same app stay apart.
runs = {}
for app in sys.argv[2:]:
    name = os.path.basename(app.rstrip("/"))[:-4]
    path = os.path.join(sys.argv[1], name + ".jsonl")
    if os.path.exists(path):
        runs[name] = [json.loads(line) for line in open(path)]

def percentile(values, share):
    values = sorted(values)
    return values[min(len(values) - 1, round(share * (len(values) - 1)))] if values else 0

def overlapping(record, start, end):
    """Busy milliseconds of the passes that ran between start and end."""
    return [ms for began, ms in record["passes"] if began < end and began + ms / 1000 > start]

for app, records in runs.items():
    fps = records[0]["fps"]
    frame = 1000 / fps
    seen = sum(record["visible"] for record in records)
    print(f"\n{app}：{len(records)} 次，{records[0]['screen']} {fps} Hz，窗口可见 {seen}/{len(records)}")
    for phase, label in [("resize", "调整窗口大小"), ("sidebar", "收起展开侧边栏"), ("switch", "切换对话")]:
        busy, dropped, hitch, seconds = [], 0, 0.0, 0.0
        for record in records:
            if phase not in record["phases"]:
                continue
            start, end = record["phases"][phase]
            seconds += end - start
            busy += overlapping(record, start, end)
            times = [t for t in record["frames"] if start <= t < end]
            for a, b in zip(times, times[1:]):
                gap = (b - a) * 1000
                if gap > frame * 1.5:
                    dropped += round(gap / frame) - 1
                    hitch += gap - frame
        if not seconds:
            print(f"  {label}：没有找到")
            continue
        work = [ms for ms in busy if ms >= 0.5]
        over = sum(ms > frame for ms in busy)
        print(f"  {label}：主线程每轮中位数 {percentile(work, 0.5):.1f} ms，95% 在 {percentile(work, 0.95):.1f} ms 内，"
              f"最长 {max(busy, default=0):.1f} ms，超过一帧 {over} 次；掉帧 {dropped} 帧，卡顿 {hitch / seconds:.1f} ms/秒")
    # The first pass opens each conversation for the first time; later passes switch back.
    for label, first in (("第一次打开", True), ("切回打开过的", False)):
        longest, total = [], []
        for record in records:
            per_pass = record.get("perPass") or len(record["switches"]) // 3
            for index, start in enumerate(record["switches"]):
                if (index < per_pass) != first:
                    continue
                passes = overlapping(record, start, start + 0.3)
                longest.append(max(passes, default=0))
                total.append(sum(passes))
        if longest:
            print(f"  {label}：最长一轮中位数 {percentile(longest, 0.5):.1f} ms、最慢 {max(longest):.1f} ms；"
                  f"主线程合计中位数 {percentile(total, 0.5):.1f} ms、最慢 {max(total):.1f} ms")
EOF
