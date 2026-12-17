#!/bin/bash
# Pictures of Mermaid diagrams in the Mac's transcript, in the background (no pointer, no window
# brought forward): a temporary Host whose stand-in Pi answers with the diagrams of
# scripts/lib/diagram-answers.json (every common type, a 120-node flowchart, a 150-message sequence,
# one written wrong), one conversation each, taken from their foot up in the dark look and the light;
# then the look switched under the first (switch-NN.png, a picture every tenth of a second, none of
# them without the diagrams) and the first answer coming in slowly in a new conversation
# (stream-NN.png, one a second: code while its fence is open, a diagram once it is closed), and its
# first diagram opened in the media viewer (viewer.png).
#   scripts/diagram-shots.sh <folder>      writes <look>-<conversation>-<step>.png there
# ORZEN_DIAGRAM_LOOKS="dark" takes one look alone; ORZEN_DIAGRAM_STEPS=3 pictures up each conversation.
set -euo pipefail
source "$(dirname "$0")/lib/checks.sh"
[ $# -eq 1 ] || { echo "用法：scripts/diagram-shots.sh <截图目录>" >&2; exit 64; }
out="$(mkdir -p "$1" && cd "$1" && pwd)"
answers="$root/scripts/lib/diagram-answers.json"
export ORZEN_PI_ANSWERS="$(mktemp "${TMPDIR:-/tmp}/orzen-diagrams.XXXXXX")"
python3 -c 'import json, sys; d = json.load(open(sys.argv[1])); d["画图 慢慢说"] = next(iter(d.values())); json.dump(d, open(sys.argv[2], "w"), ensure_ascii=False)' "$answers" "$ORZEN_PI_ANSWERS"
source "$root/scripts/lib/cards-host.sh"
chats=() titles=()
while IFS= read -r prompt; do
  id=$(call "[\"message.send\", {\"requestId\": \"$prompt\", \"create\": {\"agent\": \"pi\", \"model\": \"deepseek/deepseek-flash\", \"kind\": \"chat\"}, \"text\": \"$prompt\"}]" | new_id)
  title="${prompt#一次说完 }"
  call "[\"conversation.update\", {\"id\": \"$id\", \"title\": \"$title\"}]" > /dev/null
  chats+=("$id"); titles+=("$title")
done < <(python3 -c 'import json, sys; print("\n".join(json.load(open(sys.argv[1]))))' "$answers")
sleep 3
for look in ${ORZEN_DIAGRAM_LOOKS:-dark light}; do
  open_copy "${chats[0]}" "$look" -orzen.firstLaunchDone YES
  for index in "${!chats[@]}"; do
    [ "$index" = 0 ] || { press "${titles[$index]}"; sleep 3; }
    for step in $(seq 1 "${ORZEN_DIAGRAM_STEPS:-3}"); do
      [ "$step" = 1 ] || { "$tools/scroll" "$pid" 30 0.5 > /dev/null; sleep 1.5; }
      shot "$out/$look-$((index + 1))-$step.png"
    done
  done
done
press "${titles[0]}"; sleep 3
next_look=dark; [ "$look" = dark ] && next_look=light
"$tools/stage" look "$next_look"
for frame in $(seq -w 1 20); do shot "$out/switch-$frame.png"; sleep 0.1; done
id=$(call '["message.send", {"requestId": "stream", "create": {"agent": "pi", "model": "deepseek/deepseek-flash", "kind": "chat"}, "text": "画图 慢慢说"}]' | new_id)
call "[\"conversation.update\", {\"id\": \"$id\", \"title\": \"慢慢出字\"}]" > /dev/null
sleep 1; press "慢慢出字"
for frame in $(seq -w 1 25); do sleep 1; shot "$out/stream-$frame.png"; done
press "mermaid"; sleep 1.5; shot "$out/viewer.png"
rm -f "$ORZEN_PI_ANSWERS"
echo "截图：$out"
