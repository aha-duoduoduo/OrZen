#!/bin/bash
# Launches a Mac app several times in a row and prints the time from process start to its first
# frame: scripts/mac-launch-time.sh <App.app> [runs]. The app must support -OrZenLaunchProbe.
set -euo pipefail
app="$1"
runs="${2:-12}"
out="$(mktemp -t orzen-launch)"
trap 'rm -f "$out"' EXIT
for _ in $(seq "$runs"); do
  open -W -g -n "$app" --args -ApplePersistenceIgnoreState YES -OrZenLaunchProbe "$out"
  sleep 0.5
done
# Each line: time on the clock, CPU time used by all threads, and by the main thread alone (the work
# on the way to the first frame, less affected by how busy the machine is).
sort -n -k1 "$out" | awk '{ v[NR] = $1 } END { printf "%d 次  中位数 %.0f ms  最快 %.0f ms  最慢 %.0f ms\n", NR, v[int((NR + 1) / 2)], v[1], v[NR] }'
sort -n -k2 "$out" | awk '{ v[NR] = $2 } END { printf "CPU 时间  中位数 %.0f ms  最少 %.0f ms\n", v[int((NR + 1) / 2)], v[1] }'
sort -n -k3 "$out" | awk '{ v[NR] = $3 } END { printf "主线程 CPU 时间  中位数 %.0f ms  最少 %.0f ms\n", v[int((NR + 1) / 2)], v[1] }'
