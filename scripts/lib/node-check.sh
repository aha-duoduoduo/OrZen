# Sourced by test-host.sh and test-push.sh: the type check and node's tests of one
# folder, at once, then their outcome. Arguments: a word picks the test files whose names hold it
# (`limits` runs test/limits*.test.ts and the like), a path picks that file, --name <pattern> runs
# only the tests whose names match, --no-types leaves out the type check and --only-types runs
# nothing else.
#   [also_all=<pattern>] node_check <folder> <name> [arguments...]
node_check() {
  local folder="$1" name="$2"; shift 2
  source "$(dirname "${BASH_SOURCE[0]}")/checks.sh"
  link_from_main "$folder/node_modules"
  local files=() pattern="" types=1 tests=1
  while [ $# -gt 0 ]; do
    case "$1" in
      --name) pattern="$2"; shift 2 ;;
      --no-types) types=""; shift ;;
      --only-types) tests=""; shift ;;
      *)
        if [ -f "$root/$folder/$1" ]; then files+=("$1")
        elif [ -f "$1" ]; then files+=("$(cd "$(dirname "$1")" && pwd)/$(basename "$1")")
        else
          local found
          found=$(cd "$root/$folder" && find test -name "*$1*.test.ts" | sort)
          [ -n "$found" ] || { echo "没有名字含“$1”的测试文件" >&2; return 64; }
          while IFS= read -r file; do files+=("$file"); done <<< "$found"
        fi
        shift ;;
    esac
  done
  # All of them: the folder's own, and those the caller adds (the Host's plugins' tests).
  [ ${#files[@]} -gt 0 ] || files=("test/**/*.test.ts" ${also_all:+"$also_all"})
  new_log "$name"
  local types_log="$log.types" status=0 types_status=0
  cd "$root/$folder"
  # The type check runs beside the tests.
  [ -z "$types" ] || { npx tsc --noEmit > "$types_log" 2>&1 & }
  local checking=$!
  [ -z "$tests" ] || node --disable-warning=ExperimentalWarning --test \
    ${pattern:+--test-name-pattern="$pattern"} \
    --test-reporter=tap --test-reporter-destination="$log" \
    --test-reporter="$lib/node-test-summary.mjs" --test-reporter-destination=stdout \
    "${files[@]}" 2>> "$log" || status=$?
  if [ -n "$types" ]; then
    wait "$checking" || types_status=$?
    summarize tsc "$types_log"
    { echo; echo "# 类型检查"; cat "$types_log"; } >> "$log"
    rm -f "$types_log"
  fi
  finish "$log"
  [ "$status" -eq 0 ] && [ "$types_status" -eq 0 ]
}
