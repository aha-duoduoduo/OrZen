#!/bin/bash
# Builds the Mac app; only the outcome is printed, the whole output goes to a log.
#   scripts/build-mac.sh                       whether it builds: the test copy ("OrZen 测试",
#                                              ORZEN_TEST_BUNDLE_ID, in DerivedData.noindex/dev), which
#                                              scripts/dev-app.sh opens; each file compiled on its own, so a
#                                              change of a few files builds in seconds
#   scripts/build-mac.sh --perf                the test copy optimized as the installed one is (the whole
#                                              module at once), for measuring speed; each change then
#                                              compiles the whole app again
#   scripts/build-mac.sh --install             the OrZen in use (Release, DerivedData.noindex/mac), its
#                                              signature checked, then the running one quit and this
#                                              one opened; from the main checkout only, as it runs
#                                              from where it is built
#   scripts/build-mac.sh [--install|--perf] NAME=value…   build settings for xcodebuild, as ORZEN_TEST_HOOKS=NO
# Only the installed one is built with the app's id (Config/identity.xcconfig): another copy with its identity is what a
# notification's click may open. It is built without the test hooks (project.yml). The test copy's
# id, name and folder are fixed: another id is another app, to be allowed again in UCU and the
# system's settings. Both take the compiler's cache all checkouts share (scripts/lib/checks.sh).
source "$(dirname "$0")/lib/checks.sh"
install="" perf=""
case "${1:-}" in --install) install=1; shift ;; --perf) perf=1; shift ;; esac
for setting in "$@"; do
  case "$setting" in ORZEN_BUNDLE_ID=*|ORZEN_APP_FOLDER=*|ORZEN_APP_NAME=*|ORZEN_TEST_BUNDLE_ID=*|-derivedDataPath*|-*)
    echo "测试副本只有一个（${test_id}，“OrZen 测试”），不能换标识、名字、数据目录或构建目录；只能接 NAME=value 形式的构建设置" >&2; exit 64 ;;
  esac
done
if [ -n "$install" ] && [ "$(main_checkout)" != "$root" ]; then
  echo "装 Mac 版要在仓库自己的目录运行，不能在工作区（App 从它的构建目录启动）" >&2; exit 64
fi
app_libraries
new_log mac
one_build_at_a_time
# Apple silicon only: the app is (project.yml), and its packages need not be built for Intel too.
settings=(ONLY_ACTIVE_ARCH=YES "${cache_settings[@]}")
if [ -n "$install" ]; then
  derived=DerivedData.noindex/mac settings+=(ORZEN_TEST_HOOKS=NO)
else
  derived=DerivedData.noindex/dev settings+=("ORZEN_BUNDLE_ID=$test_id" "ORZEN_APP_FOLDER=$test_id" "ORZEN_APP_NAME=OrZen 测试" DEBUG_INFORMATION_FORMAT=dwarf)
  # No update feed: the test copy never takes a released build in place of itself.
  settings+=(ORZEN_UPDATE_FEED=)
  [ -n "$perf" ] || settings+=(SWIFT_COMPILATION_MODE=singlefile)
fi
app="$root/$derived/Build/Products/Release/OrZen.app"
status=0
# The Host the app carries (scripts/embed-host.sh puts it in); built again only when it changed.
(cd "$root" && scripts/build-host-bundle.sh && xcodegen generate && xcodebuild -project OrZen.xcodeproj -scheme OrZenMac -configuration Release \
  -destination 'platform=macOS' -derivedDataPath "$derived" -allowProvisioningUpdates "${settings[@]}" "$@" build) > "$log" 2>&1 || status=$?
summarize build "$log"
# Xcode put this build on the system's list of apps; scripts/dev-app.sh puts back the copy it opens.
if [ -z "$install" ] && ! ps -axo comm= | grep -Fx "$app/Contents/MacOS/OrZen" >/dev/null; then
  "$lsregister" -u "$app" >/dev/null 2>&1 || true
fi
if [ "$status" -eq 0 ] && [ -n "$install" ]; then
  if ! codesign --verify --deep --strict "$app" >> "$log" 2>&1; then
    echo "签名校验：失败"; tail -3 "$log"; finish "$log"; exit 1
  fi
  osascript -e "tell application id \"$app_id\" to quit" >> "$log" 2>&1 || true
  # Its own process, found by the path it runs from: the test copy's has the same name.
  running() { ps -axo pid=,comm= | awk -v path="$app/Contents/MacOS/OrZen" '{ pid = $1; sub(/^ *[0-9]+ /, "") } $0 == path { print pid }'; }
  for _ in $(seq 1 80); do [ -n "$(running)" ] || break; sleep 0.25; done
  if [ -n "$(running)" ]; then echo "安装：旧的 OrZen 没有退出，没有打开新的"; finish "$log"; exit 1; fi
  open -g "$app"
  echo "安装：已打开 $(defaults read "$app/Contents/Info" CFBundleShortVersionString)（$(defaults read "$app/Contents/Info" CFBundleVersion)）"
fi
finish "$log"
exit "$status"
