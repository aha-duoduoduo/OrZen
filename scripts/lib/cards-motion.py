"""Reads the record of scripts/mac-cards-motion.sh: each showing and putting away of the cards, how
long the main thread was held, and where the text was each time it could be drawn."""
import json, os, sys

record = json.loads(open(os.path.join(sys.argv[1], "passes.jsonl")).readlines()[-1])
places, starts = record["places"], record["switches"]
print("窗口可见" if record["visible"] else "窗口不在当前桌面上", f"{record['fps']} Hz")
for index, start in enumerate(starts):
    end = starts[index + 1] if index + 1 < len(starts) else start + 2.5
    before = [x for t, x in places if t < start]
    during = [(t, x) for t, x in places if start <= t < end]
    if not before or len(during) < 2 or abs(during[-1][1] - before[-1]) < 1:
        continue
    origin, target = before[-1], during[-1][1]
    way = target - origin
    passes = [ms for began, ms in record["passes"] if began < start + 0.6 and began + ms / 1000 > start - 0.02]
    gone = [(t - start, (x - origin) / way if way else 0) for t, x in during]
    # Frame by frame at 60 Hz: the newest place known at each refresh once the first is.
    steps, last = [], 0.0
    tick, at = gone[0][0], 0
    while tick < 1.2:
        while at + 1 < len(gone) and gone[at + 1][0] <= tick:
            at += 1
        steps.append(gone[at][1] - last)
        last = gone[at][1]
        tick += 1 / 60
    moving = sum(step > 0.002 for step in steps)
    print(f"{'打开' if index % 2 == 0 else '关闭'} 第 {index // 2 + 1} 次：正文移动 {way:.0f} 点；第一帧在 {gone[0][0] * 1000:.0f} 毫秒，"
          f"已走 {gone[0][1]:.0%}；单帧最多走 {max(steps, default=0):.0%}；看得到移动 {moving} 帧；主线程最长 {max(passes, default=0):.0f} 毫秒")
