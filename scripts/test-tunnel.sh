#!/bin/bash
# The tunnel's (Tunnel/'s) Go tests; only the outcome is printed, the whole output goes to a log.
#   scripts/test-tunnel.sh              all of them
#   scripts/test-tunnel.sh <pattern>    only the tests whose names match, as go test -run
#
# The test program is built to one place and signed with the development certificate under one
# identifier: its relay and nodes listen on every interface, and the firewall asked again for each
# program `go test` built in a new temporary folder, unsigned (2026-11-28, eleven of them). Signed
# the same, the program is allowed once. Not signed, the tests run as before.
source "$(dirname "$0")/lib/checks.sh"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH" GOTOOLCHAIN=auto
SIGNER="${ORZEN_TEST_SIGNER:-Apple Development: DUO SUN (62347Z663C)}"
IDENTIFIER="$app_id.tunnel-test"
program="$logs/tunnel-test/Tunnel.test"
new_log tunnel
status=0
mkdir -p "$(dirname "$program")"
built="$program.$$"
# The other packages have no tests: built, so they still have to compile.
if (cd "$root/Tunnel" && go build ./... && go test -c -o "$built" .) > "$log.build" 2>&1 \
  && codesign --force --sign "$SIGNER" --identifier "$IDENTIFIER" "$built" >> "$log.build" 2>&1; then
  mv -f "$built" "$program"
  (cd "$root/Tunnel" && go tool test2json -t -p github.com/aha-duoduoduo/OrZen/Tunnel "$program" -test.v=test2json ${1:+-test.run "$1"}) > "$log.json" 2>&1 || status=$?
else
  rm -f "$built"
  echo "（测试程序没有签上名，照原来的方式运行：$(tail -1 "$log.build")）"
  (cd "$root/Tunnel" && go test -json ${1:+-run "$1"} ./...) > "$log.json" 2>&1 || status=$?
fi
summarize go "$log.json"
# The log is what go test prints, not its events, after what building and signing said.
{ cat "$log.build"; python3 "$lib/summarize.py" go-text "$log.json"; } > "$log" && rm -f "$log.json" "$log.build"
finish "$log"
exit "$status"
