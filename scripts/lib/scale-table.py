"""The results of scripts/scale-check.sh as a table, and what is much slower in the longest
conversation than in the shortest: exits 1 when something is, or a length asked for was not measured.
    scale-table.py <results.json> [lengths asked for, as one argument: "500 10000 100000"]"""
import json
import sys

rows = [json.loads(line) for line in open(sys.argv[1])]
rows = [row for row in rows if "id" in row]
if not rows:
    sys.exit("没有结果")

for row in rows:
    if "memoryEndMB" in row:
        row["memoryGrewMB"] = max(0, row["memoryEndMB"] - row["memoryMB"])
    if "heldEndMB" in row:
        row["heldGrewMB"] = max(0, row["heldEndMB"] - row["heldMB"])
    for part in ("scroll", "fling", "bar", "answer"):
        if row.get(part, {}).get("of"):
            row[part]["lateShare"] = row[part]["late"] / row[part]["of"] * 100


def at(row, path):
    for key in path.split("."):
        row = row.get(key) if isinstance(row, dict) else None
    return row


# What is measured, how it reads, and how much more the longest may take than the shortest before it
# counts: a quarter and this much, or this much alone as (this much,); None, only shown. Set on
# 2026-12-28 from two versions measured in turn, 14 runs, and from versions made slow and made to lose
# memory on purpose: 2 ms more of work a frame, 67 MB lost. Of the same build no frame came late, or one in
# twenty, by the minute: late frames count only past twice that, what the app does for a frame at once.
# With the processor full, a fast scroll's frame takes 1.2 ms more in the longest, hence its 2.
measures = [
    ("items", "条目", None), ("sections", "段", None), ("openMs", "打开（毫秒）", 60), ("openBytes", "打开下载（字节）", None),
    ("scroll.work.mean", "滚动每帧的工作（毫秒）", (1.2,)), ("scroll.frames.p95", "滚动每帧，慢的 5%", None), ("scroll.lateShare", "滚动掉帧（%）", 10), ("scroll.blank", "滚动时空白的帧", 5), ("scroll.jumps", "滚动时跳动", 0),
    ("fling.work.mean", "快速滚动每帧的工作（毫秒）", (2,)), ("fling.frames.p95", "快速滚动每帧，慢的 5%", None), ("fling.lateShare", "快速滚动掉帧（%）", 10), ("fling.blank", "快速滚动空白的帧", None), ("fling.jumps", "快速滚动跳动", 0),
    ("bar.work.mean", "拖进度条每帧的工作（毫秒）", None), ("bar.frames.p95", "拖进度条每帧，慢的 5%", None), ("bar.lateShare", "拖进度条掉帧（%）", 10), ("bar.frames.max", "拖进度条最长一帧（毫秒）", 60), ("bar.held", "拖进度条时最多持有的条目", None),
    ("bar.again", "拖进度条时放掉后又读过一次的段", None), ("scroll.rounds", "滚动时反复放掉又读回的段", None), ("fling.rounds", "快速滚动时反复放掉又读回的段", None), ("bar.rounds", "拖进度条时反复放掉又读回的段", None),
    ("middleMs", "跳到中间（毫秒）", 60), ("topMs", "跳到最上面（毫秒）", 60), ("topHeld", "跳前最上面的段已在手上", None), ("footMs", "回到底部（毫秒）", 60),
    ("find.firstMs", "查找第一处（毫秒）", None), ("find.allMs", "查找全部（毫秒）", None), ("find.count", "查找处数", None), ("find.nextMs", "下一处（毫秒）", 60),
    ("sentMs", "发送上屏（毫秒）", 10), ("stepsMs", "五千步用时（毫秒）", None),
    ("answer.gap.p50", "出字间隔，中位", 15), ("answer.gap.p95", "出字间隔，慢的 5%", 25), ("answer.gap.max", "出字间隔，最长", None),
    ("answer.build.p50", "整理，中位", (4,)), ("answer.build.p95", "整理，慢的 5%", 10), ("answer.main.p95", "主线程，慢的 5%", 3), ("answer.work.mean", "出字时每帧的工作（毫秒）", (1.2,)), ("answer.frames.p95", "出字时每帧，慢的 5%", None), ("answer.lateShare", "出字时掉帧（%）", 10),
    ("answer.processor", "出字时处理器（%）", 8), ("openTurnMs", "展开一轮（毫秒）", 20),
    ("returnMs.p50", "切回来，中位（毫秒）", 30), ("returnMs.max", "切回来，最慢（毫秒）", None), ("returnBytes", "切换十次下载（字节）", 200_000),
    ("away.laid", "离开时仍在整理", None), ("away.stale", "回来第一眼不是最新", None), ("away.moved", "回来时位置移动（点）", None), ("away.grew", "离开时上方多出的高度", None),
    ("rest.restless", "停手后还在读段或移动的位置", None), ("rest.blank", "停手后一直空白的位置", None), ("pagesOver", "没有释放的正文", None),
    ("memoryMB", "打开后内存（MB）", None), ("memoryEndMB", "最后内存（MB）", None), ("memoryGrewMB", "期间多用的内存（MB）", None), ("heldMB", "打开后使用中的内存（MB）", None), ("heldGrewMB", "期间多出的使用中的内存（MB）", (20,)), ("heightOff", "打开时全长的误差（%）", 3), ("placeOff", "位置误差最大处（%）", 3), ("heldItems", "持有条目", None), ("heightAtOpen", "打开时高度", None), ("heightAtEnd", "最后高度", None),
]


def show(value):
    return "" if value is None else f"{value:,.1f}" if isinstance(value, float) and value < 1000 else f"{value:,.0f}"


print("\t".join(["", *(row["title"] for row in rows)]))
for path, name, _ in measures:
    print("\t".join([name, *(show(at(row, path)) for row in rows)]))
plain = [row for row in rows if "openTurnMs" in row or "scroll" in row]
fetched = {"middleMs", "topMs", "find.nextMs"}
grown = []
for path, name, room in measures:
    if room is None or len(plain) < (3 if path in fetched else 2):
        continue
    short, long = at(plain[1 if path in fetched else 0], path), at(plain[-1], path)
    if long is None or short is None:
        continue
    # The top section still held from dragging the bar is shown in a millisecond, one to read takes
    # some 70 at any length: 10,000 items had theirs held and 100,000 not on some runs (2026-12-17).
    if path == "topMs" and at(plain[1], "topHeld") != at(plain[-1], "topHeld"):
        continue
    if long < 0 or long > (short + room[0] if isinstance(room, tuple) else short * 1.25 + room):
        grown.append(f"{name}：{show(short)} → {show(long)}")
grown += [f"{row['title']}，{name}：{show(at(row, path))}" for path, name, _ in measures if path in ("rest.restless", "rest.blank", "pagesOver", "scroll.rounds", "fling.rounds", "bar.rounds", "away.laid", "away.stale") for row in rows if at(row, path)]
grown += [f"{row['title']}，回来时位置移动：{show(at(row, 'away.moved'))} 点" for row in rows if not -0.01 <= (at(row, "away.moved") or 0) <= 1.5]
failed = [f"{row['title']}：{row['error']}" for row in rows if "error" in row]
seen = {row["title"] for row in plain} | {row["title"] for row in rows if "error" in row}
if len(sys.argv) > 2:
    failed += [f"{items} 条：没有量到" for items in sys.argv[2].split() if f"{items} 条" not in seen]
elif len(plain) < 2:
    failed.append("少于两个长度，没有比较")
if grown or failed:
    print("随长度变慢、停手后停不下来，或没有量完：\n  " + "\n  ".join(grown + failed))
    sys.exit(1)
print("最长的和最短的一样快" if len(plain) > 1 else "只量了一个长度，没有比较")
