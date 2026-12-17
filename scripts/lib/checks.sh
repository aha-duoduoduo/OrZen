# Sourced by the check scripts (test-*.sh, build-*.sh, ios-ui-test.sh): each runs to the end, prints a
# few lines of outcome and keeps the whole output in a log, whose path it prints; its exit code says
# whether the check passed. Logs are kept two days, in $ORZEN_CHECK_LOGS (by default the system's
# temporary folder).
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
lib="$root/scripts/lib"
HOST_DIR="$root/Host"; source "$root/Host/bin/identity.sh"
app_id="$(identity ORZEN_BUNDLE_ID)"
test_id="$(identity ORZEN_TEST_BUNDLE_ID)"
# The system's list of apps opens one by its id from any copy on the list, and Xcode adds each
# build to it, every checkout's: on 2026-12-06 `open -b` started another checkout's test copy,
# which connected to the user's own Host. So the system knows the test copy only while
# scripts/dev-app.sh has it open, and only the copy it opened.
lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
# The copies on the list that are on disk: the list keeps folders long deleted too, which open nothing
# and cannot be taken off.
test_copies() {
  "$lsregister" -dump 2>/dev/null | awk -v id="$test_id" '
    /^path:/ { path = $0; sub(/^path: */, "", path); sub(/ \(0x[0-9a-f]+\)$/, "", path) }
    $1 == "identifier:" && $2 == id { print path }' | while IFS= read -r copy; do [ -d "$copy" ] && echo "$copy"; done
  return 0
}
forget_test_copies() {
  local copy
  while IFS= read -r copy; do
    [ -n "$copy" ] && [ "$copy" != "${1:-}" ] && "$lsregister" -u "$copy" >/dev/null 2>&1 || true
  done <<< "$(test_copies)"
}
logs="${ORZEN_CHECK_LOGS:-${TMPDIR:-/tmp}}"; logs="${logs%/}/orzen-checks"
mkdir -p "$logs"
find "$logs" -type f -mtime +2 -delete 2>/dev/null || true
check_started=$(date +%s)

new_log() { log="$logs/$1-$(date +%m%d-%H%M%S)-$$.log"; : > "$log"; }

summarize() { python3 "$lib/summarize.py" "$1" "$2"; }

finish() { echo "完整输出：$*（共 $(( $(date +%s) - check_started )) 秒${waited:+，其中排队 $waited 秒}）"; }

main_checkout() { dirname "$(cd "$root" && git rev-parse --path-format=absolute --git-common-dir)"; }

link_from_main() {
  local main; main="$(main_checkout 2>/dev/null)" || return 0
  [ "$main" != "$root" ] || return 0
  for path in "$@"; do
    if [ ! -e "$root/$path" ] && [ -e "$main/$path" ] && [ -d "$(dirname "$root/$path")" ]; then
      ln -s "$main/$path" "$root/$path"
      echo "（从主目录链接了 ${path}）"
    fi
  done
}

app_libraries() {
  link_from_main Tunnel/dist OrZenKit/Vendor
  [ -d "$root/Tunnel/dist/OrZenTunnel.xcframework" ] || "$root/scripts/build-tunnel.sh" app
  "$root/scripts/fetch-onnxruntime.sh"
}

# The app builds (Mac and phone), one at a time on this Mac: on 2026-11-29 four Mac builds at once
# filled the memory and the swap, and each took 25 minutes instead of two. Another build waits for
# the lock, which goes with the script however it ends; one whose build was killed leaves it behind.
build_lock="$HOME/Library/Caches/orzen-build.lock"
one_build_at_a_time() {
  local owner told="" asked; asked=$(date +%s)
  until mkdir "$build_lock" 2>/dev/null; do
    owner=$(cat "$build_lock/pid" 2>/dev/null || true)
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then rm -rf "${build_lock:?}"; continue; fi
    [ -n "$told" ] || echo "等另一个构建结束（进程 ${owner:-?}）…" >&2
    told=1
    sleep 2
  done
  echo $$ > "$build_lock/pid"
  [ -z "$told" ] || waited=$(( $(date +%s) - asked ))
  trap 'rm -rf "${build_lock:?}"' EXIT
}

xcode_cas="$HOME/Library/Developer/Xcode/DerivedData/CompilationCache.noindex"
cache_settings=(COMPILATION_CACHE_ENABLE_CACHING=YES "COMPILATION_CACHE_CAS_PATH=$xcode_cas" COMPILATION_CACHE_LIMIT_SIZE=12G
  SWIFT_ENABLE_PREFIX_MAPPING=YES SWIFT_ENABLE_PROJECT_PREFIX_MAPPING=YES "SWIFT_OTHER_PREFIX_MAPPINGS=$root=/^wt"
  CLANG_ENABLE_PREFIX_MAPPING=YES CLANG_ENABLE_PROJECT_PREFIX_MAPPING=YES "CLANG_OTHER_PREFIX_MAPPINGS=$root=/^wt"
  COMPILER_INDEX_STORE_ENABLE=NO INDEX_ENABLE_DATA_STORE=NO)
