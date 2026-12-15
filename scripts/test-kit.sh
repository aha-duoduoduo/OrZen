#!/bin/bash
# The shared library's (OrZenKit's) tests; only the outcome is printed, the whole output goes to a log.
#   scripts/test-kit.sh              all of them
#   scripts/test-kit.sh <filter>…    only the suites or tests whose names match, as swift test --filter
source "$(dirname "$0")/lib/checks.sh"
link_from_main OrZenKit/Vendor
"$root/scripts/fetch-onnxruntime.sh"
new_log kit
filters=()
for filter in "$@"; do filters+=(--filter "$filter"); done
status=0
# The pins as Xcode keeps them, the Mac app's Sparkle among them: Xcode writes the whole
# project's into this package's Package.resolved, and SwiftPM alone would drop that pin again.
swift test --package-path "$root/OrZenKit" --only-use-versions-from-resolved-file ${filters[@]+"${filters[@]}"} > "$log" 2>&1 || status=$?
summarize swift "$log"
finish "$log"
exit "$status"
