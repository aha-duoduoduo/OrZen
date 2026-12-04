#!/bin/bash
# Host's tests and type check, at once; only the outcome is printed, the whole output goes to a log.
#   scripts/test-host.sh                         all of them, the plugins' beside them too
#   scripts/test-host.sh <word>…                 the test files whose names hold the word, or a file's path
#   scripts/test-host.sh --name <pattern>        only the tests whose names match
#   scripts/test-host.sh --no-types              without the type check
source "$(dirname "$0")/lib/node-check.sh"
also_all='../Plugins/*/*.test.ts' node_check Host host "$@"
