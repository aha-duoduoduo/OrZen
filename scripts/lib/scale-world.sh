# What the checks of long conversations share (scripts/scale-check.sh): the conversations they
# measure, the app's log and the wait for its results. Made on a Host of the run's own: one of about
# 500 items, one of 10 000 and one of 100 000, and a short one to switch to and from; with
# ORZEN_SCALE_ITEMS="500 10000" those lengths alone. The last, 一轮, gets a turn of 5000 steps from the
# app. And 协调, a coordinator's of 900 turns, most of them folded into lines, opened first and again
# last. Sourced after checks.sh; needs ORZEN_PORT, ORZEN_TOKEN, $data (the Host's folder is in it),
# host_pid, and `start_again`, which starts that Host again and sets host_pid. Sets scale_ids.
scale_world() {
  local items id turns folded ids=() lengths=() title have
  scale_chat() {
    id=$(node scripts/host-call.mjs "[\"message.send\", {\"requestId\": \"$1\", \"create\": {\"agent\": \"pi\", \"model\": \"deepseek/deepseek-flash\", \"kind\": \"chat\"}, \"text\": \"回话：$1\"}]" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["conversationId"])')
    node scripts/host-call.mjs "[\"conversation.update\", {\"id\": \"$id\", \"title\": \"$1\"}]" > /dev/null
  }
  if [ -n "${ORZEN_SCALE_ANSWERS:-}" ]; then
    # One long enough to scroll, for answers arriving in it.
    scale_chat "500 条"
    node scripts/seed-turns.mjs "$id" 100
    scale_ids="$id"
    return 0
  fi
  for items in ${ORZEN_SCALE_ITEMS:-500 10000 100000}; do
    scale_chat "$items 条"
    node scripts/seed-turns.mjs "$id" 100
    ids+=("$id"); lengths+=("$items")
  done
  scale_chat "一轮很多步"; have="$id"
  node scripts/seed-turns.mjs "$id" 20
  scale_chat "短对话"
  scale_chat "协调"; folded="$id"
  node scripts/seed-turns.mjs "$id" 20
  kill "$host_pid"; wait "$host_pid" 2> /dev/null || true
  # The seeded turns are about five items each; how many it takes is counted.
  for items in "${!ids[@]}"; do
    turns=$(sqlite3 "$data/host/host.sqlite" "SELECT ${lengths[$items]} * COUNT(DISTINCT turn_id) / COUNT(*) FROM items WHERE conversation_id = '${ids[$items]}'")
    [ "$turns" -le 101 ] || node --disable-warning=ExperimentalWarning scripts/seed-turns.mjs "${ids[$items]}" "$turns" "$data/host/host.sqlite"
  done
  ORZEN_SEED_FOLDED=1 node --disable-warning=ExperimentalWarning scripts/seed-turns.mjs "$folded" 900 "$data/host/host.sqlite"
  start_again
  scale_ids=$(IFS=,; echo "$folded,${ids[*]},$have,$folded")
}

# The app's own log, each step as it is measured.
follow_log() { local test_subsystem="$1"; shift; "$@" log stream --level info --style compact --predicate "subsystem == \"$test_subsystem\" AND category == \"perf\"" > "$folder/app.log" 2>&1 & logger=$!; }

# Waits for the app's last line.
measured() {
  for _ in $(seq 1 2400); do
    grep -q '"done"' "$results" 2> /dev/null && return 0
    kill -0 "$pid" 2> /dev/null || { echo "App 提前退出了" >&2; return 1; }
    sleep 1
  done
  echo "40 分钟还没量完" >&2; return 1
}
