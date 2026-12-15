#!/bin/bash
# Builds and opens the test copy of OrZen ("OrZen 测试", ORZEN_TEST_BUNDLE_ID), the one test copy on
# this Mac: its own settings and cache, so it runs beside the OrZen in use, and allowed once in UCU
# and the system's settings. The build is scripts/build-mac.sh's.
#   scripts/dev-app.sh [--fresh] [--perf] [app arguments…]   build, wait for the test copy to be free,
#                                                    quit the running one, open this checkout's; --perf
#                                                    builds it optimized as the installed one is
#   scripts/dev-app.sh --build                        only build
#   scripts/dev-app.sh --quit                         quit it and free it for the others; a Host it
#                                                    installed is taken off this Mac first
# It installs the Host it carries only with -OrZenInstallHost YES (docs/host-in-app.md), and connects to
# this Mac's Host only then or with -OrZenLocalHost. The system knows only the copy open now, so
# nothing opens another checkout's by the id (scripts/lib/checks.sh).
# One checkout has it at a time, across conversations: another waits until it is quit, or until 30
# minutes after it was last opened. --fresh opens it as a Mac without OrZen has it: its settings,
# Application Support folder, caches, saved windows and login keychain items deleted first (it keeps
# its owner identity in its settings, OrZenShared/Model/Owner.swift).
set -euo pipefail
source "$(dirname "$0")/lib/checks.sh"
app="$root/DerivedData.noindex/dev/Build/Products/Release/OrZen.app"
lease="$HOME/Library/Caches/orzen-test-copy"
lease_minutes=30

# The test copy's processes, from wherever they were built: each OrZen.app running, by its id.
running() {
  ps -axo pid=,comm= | while read -r pid path; do
    [[ "$path" == */OrZen.app/Contents/MacOS/OrZen ]] || continue
    [ "$(defaults read "${path%/Contents/MacOS/OrZen}/Contents/Info" CFBundleIdentifier 2>/dev/null)" = "$test_id" ] && echo "$pid"
  done
  return 0
}
quit() {
  [ -n "$(running)" ] || return 0
  osascript -e "tell application id \"$test_id\" to quit" >/dev/null 2>&1 || true
  for _ in $(seq 1 40); do [ -n "$(running)" ] || return 0; sleep 0.25; done
  for pid in $(running); do kill "$pid" 2>/dev/null || true; done
}
# The Host's login item is the test copy's: it installed it. grep reads all of the output, as -q
# would end the pipe early, which pipefail counts as a failure.
host_id="$(identity ORZEN_HOST_ID)"
test_host() { launchctl print "gui/$(id -u)/$host_id" 2>/dev/null | grep "parent bundle identifier = $test_id\$" >/dev/null; }
# Takes it off as the app does (-OrZenUninstallHost): its login item, data, logs and token.
remove_test_host() {
  test_host || return 0
  if [ -d "$app" ]; then
    open -g "$app" --args -ApplePersistenceIgnoreState YES -OrZenUninstallHost YES
    for _ in $(seq 1 80); do test_host || break; sleep 0.25; done
    # The app quits by itself once the files and the token are gone too.
    for _ in $(seq 1 40); do [ -n "$(running)" ] || break; sleep 0.25; done
    quit
  fi
  if test_host; then
    echo "测试副本装的主机还在运行（$host_id）：运行 scripts/dev-app.sh -OrZenUninstallHost YES 卸掉" >&2; return 1
  fi
  echo "测试副本装的主机已卸掉（$host_id）"
}
# Whose it is: the checkout that opened it, while it runs and for 30 minutes since.
holder() {
  [ -f "$lease/owner" ] && [ -n "$(running)" ] || return 0
  local since; since=$(stat -f %m "$lease/owner")
  [ $(( $(date +%s) - since )) -lt $((lease_minutes * 60)) ] && cat "$lease/owner"
  return 0
}
# Taking it and opening it are one step, so two waiting at once do not both open theirs.
mutex="$lease.lock"
take_mutex() { until mkdir "$mutex" 2>/dev/null; do
  owner=$(cat "$mutex/pid" 2>/dev/null || true)
  if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then rm -rf "${mutex:?}"; fi
  sleep 0.5; done; echo $$ > "$mutex/pid"; trap 'rm -rf "${mutex:?}"' EXIT; }

if [ "${1:-}" = "--quit" ]; then
  take_mutex
  holding="$(holder)"
  if [ -n "$holding" ] && [ "$holding" != "$root" ]; then echo "测试副本正被 $holding 使用，没有退出它" >&2; exit 1; fi
  quit; left=0; remove_test_host || left=1; forget_test_copies
  rm -rf "${lease:?}"; echo "测试副本已退出"; exit "$left"
fi
fresh="" perf=()
[ "${1:-}" = "--fresh" ] && { fresh=1; shift; }
[ "${1:-}" = "--perf" ] && { perf=(--perf); shift; }
"$root/scripts/build-mac.sh" ${perf[@]+"${perf[@]}"}
[ "${1:-}" = "--build" ] && exit 0

told=""
while :; do
  take_mutex
  holding="$(holder)"
  [ -z "$holding" ] || [ "$holding" = "$root" ] && break
  rm -rf "${mutex:?}"; trap - EXIT
  [ -n "$told" ] || echo "测试副本正被 $holding 使用，等它退出（最迟 $(date -r $(( $(stat -f %m "$lease/owner") + lease_minutes * 60 )) +%H:%M)）…" >&2
  told=1; sleep 3
done
quit
if [ -n "$fresh" ]; then
  defaults delete "$test_id" >/dev/null 2>&1 || true
  rm -rf "$HOME/Library/Application Support/$test_id" "$HOME/Library/Caches/$test_id" "$HOME/Library/HTTPStorages/$test_id" \
    "$HOME/Library/Saved Application State/$test_id.savedState"
  # Its items in the login keychain (OrZenShared/Model/Keychain.swift): the tokens Hosts gave it, its
  # device key, its push secret. One goes at each call.
  for kind in machine device push owner voice; do
    while security delete-generic-password -s "$test_id.$kind" >/dev/null 2>&1; do :; done
  done
fi
mkdir -p "$lease"; echo "$root" > "$lease/owner"
touch "$app"
forget_test_copies "$app"
open -g "$app" --args -ApplePersistenceIgnoreState YES "$@"
for _ in $(seq 1 40); do [ -z "$(running)" ] || break; sleep 0.25; done
if [ "$(test_copies)" != "$app" ]; then
  echo "系统记着的测试副本不止这一份：" >&2; test_copies >&2; exit 1
fi
# Opened without being given a Host on this Mac, it leaves this Mac's Host alone: one
# that connects to its port in the first three seconds is quit.
case " $* " in *" -OrZenInstallHost "*|*" -OrZenLocalHost "*) ;; *)
  port="$(identity ORZEN_HOST_PORT)"
  for _ in $(seq 1 12); do
    if lsof -nP -a -p "$(running | paste -sd , -)" -iTCP:"$port" >/dev/null 2>&1; then
      quit; echo "测试副本没带参数却连了这台 Mac 的主机（端口 ${port}），已退出它" >&2; exit 1
    fi
    sleep 0.25
  done ;;
esac
echo "测试副本已打开（${test_id}，用完 scripts/dev-app.sh --quit）"
