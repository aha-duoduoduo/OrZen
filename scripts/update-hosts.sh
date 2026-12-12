#!/bin/bash
# Two temporary Hosts for trying the Mac's Host updates (设置 › 设备与连接 › 全部更新) with no Host
# updated: “本机测试” stands for this Mac's and “远端测试” for another host, each behind a stand-in
# (Host/test/fake-update.mjs) that says it can update and is behind, and plays the update out as its
# mode says (normal, drop, updated, nocommit, same, carried). The Hosts run from this checkout on an
# empty folder, with the agents' updates off, so 全部更新 installs nothing on this Mac. Docs: docs/host-updates.md.
#   scripts/update-hosts.sh start [remote mode] [staging seconds]   the Hosts and stand-ins, and the
#                                         test copy opened on them (remote: normal 3 when not given)
#   scripts/update-hosts.sh remote|local <mode> [staging seconds]   that stand-in anew, in this mode
#   scripts/update-hosts.sh log                                     what the stand-ins did
#   scripts/update-hosts.sh stop                                    all of it stopped and removed
set -euo pipefail
source "$(dirname "$0")/lib/checks.sh"
cd "$root"
state="${TMPDIR:-/tmp}/orzen-update-hosts"
# Hosts on 27101 and 27102, their stand-ins on 27111 and 27112, where the test copy connects.
host_ports=(27101 27102); standin_ports=(27111 27112); names=(本机测试 远端测试); sides=(local remote)

standin() { # side mode seconds
  local index=0; [ "$1" = remote ] && index=1
  [ -f "$state/$1.pid" ] && kill "$(cat "$state/$1.pid")" 2>/dev/null || true
  sleep 0.3
  node Host/test/fake-update.mjs "${standin_ports[$index]}" "${host_ports[$index]}" "${names[$index]}" "$2" "${3:-3}" > "$state/$1.log" 2>&1 &
  echo $! > "$state/$1.pid"
}

stop() {
  [ -d "$state" ] || { echo "没有在运行的临时主机"; return 0; }
  scripts/dev-app.sh --quit || true
  for file in "$state"/*.pid; do [ -f "$file" ] && kill "$(cat "$file")" 2>/dev/null || true; done
  rm -rf "${state:?}"
  echo "临时主机和替身已停掉"
}

case "${1:-}" in
  start)
    [ ! -d "$state" ] || { echo "已经在运行；先 scripts/update-hosts.sh stop" >&2; exit 1; }
    for port in "${host_ports[@]}" "${standin_ports[@]}"; do
      ! lsof -nP -iTCP:"$port" -sTCP:LISTEN > /dev/null 2>&1 || { echo "端口 $port 被占用" >&2; exit 1; }
    done
    link_from_main Host/node_modules
    mkdir -p "$state"
    for index in 0 1; do
      data="$state/${sides[$index]}"; mkdir -p "$data/projects/.chats"
      (cd Host && ORZEN_DATA_DIR="$data/host" ORZEN_CHAT_ROOT="$data/projects/.chats" ORZEN_DEFAULT_CWD="$data/projects" \
        ORZEN_HOST_NAME="${names[$index]}" ORZEN_PORT="${host_ports[$index]}" ORZEN_TOKEN=test ORZEN_ONLY_AGENTS=pi ORZEN_PI_PATH=/nonexistent \
        ORZEN_DISABLED_EXTENSIONS="agent-updates,webhooks,relay,ucu,keep-awake,automation,import,handoff,limits,usage,tunnel,titles" \
        exec node --disable-warning=ExperimentalWarning src/main.ts) > "$data/host.log" 2>&1 &
      echo $! > "$state/${sides[$index]}-host.pid"
    done
    for index in 0 1; do
      for _ in $(seq 150); do curl -sf "http://127.0.0.1:${host_ports[$index]}/healthz" > /dev/null && break; sleep 0.2; done
      curl -sf "http://127.0.0.1:${host_ports[$index]}/healthz" > /dev/null || { echo "临时主机 ${names[$index]} 没有起来：$state/${sides[$index]}/host.log" >&2; stop; exit 1; }
    done
    standin local normal 3
    standin remote "${2:-normal}" "${3:-3}"
    scripts/dev-app.sh -OrZenLocalHost "ws://127.0.0.1:${standin_ports[0]}/v2/socket" -OrZenTestMachines "远端测试=ws://127.0.0.1:${standin_ports[1]}/v2/socket"
    echo "设置 › 设备与连接 里点“全部更新”；scripts/update-hosts.sh log 看替身收到了什么，用完 scripts/update-hosts.sh stop" ;;
  remote|local)
    [ -d "$state" ] || { echo "没有在运行的临时主机" >&2; exit 1; }
    standin "$1" "${2:?模式：normal、drop、updated、nocommit、same 或 carried}" "${3:-3}"; sleep 0.5; cat "$state/$1.log" ;;
  log) cat "$state"/local.log "$state"/remote.log ;;
  stop) stop ;;
  *) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
