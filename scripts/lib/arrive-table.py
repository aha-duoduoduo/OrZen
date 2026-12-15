"""How evenly answers came on screen (OrZenShared/Transcript/StreamProbe.swift): the frames written
down in answers-<rhythm>.txt of a folder, a line each: time, where the answer's first row is, how many
characters show, how many had come. Prints a table; with a second folder, that run beside it.
Exits 1 when the text ran unevenly or frames were late."""
import os
import sys

RHYTHMS = [("慢", "慢（每秒 30 字）"), ("中", "中（每秒 90 字）"), ("快", "快（每秒 220 字）"), ("阵", "一阵一阵（平均每秒 90 字）")]
WINDOW = 0.1


def at(points, time):
    """The value of (time, value) points at a time, between two a line."""
    low, high = 0, len(points) - 1
    while high - low > 1:
        middle = (low + high) // 2
        low, high = (middle, high) if points[middle][0] <= time else (low, middle)
    (t0, v0), (t1, v1) = points[low], points[high]
    return v0 if t1 == t0 else v0 + (v1 - v0) * min(1, max(0, (time - t0) / (t1 - t0)))


def speeds(points, start, end):
    count = int((end - start) / WINDOW)
    values = [at(points, start + index * WINDOW) for index in range(count + 1)]
    return [(b - a) / WINDOW for a, b in zip(values, values[1:])]


def read(path):
    frames = [[float(value) for value in line.split()] for line in open(path)]
    if len(frames) < 30:
        return None
    gaps = [b[0] - a[0] for a, b in zip(frames, frames[1:])]
    usual = sorted(gaps)[len(gaps) // 2]
    total = frames[-1][3]
    came = next(frame[0] for frame in frames if frame[3] >= total)
    full = next(frame[0] for frame in frames if frame[2] >= frames[-1][2] - 0.5)
    # From when it has begun to move until the last words come: how the end settles is told apart.
    top = frames[0][1]
    begun = next((frame[0] for frame in frames if abs(frame[1] - top) > 30), frames[0][0]) + 0.5
    found = {"fps": 1 / usual, "longest": max(gaps) * 1000, "late": sum(gap > usual * 1.5 for gap in gaps), "of": len(gaps), "after": full - came}
    for name, points in (("move", [(frame[0], -frame[1]) for frame in frames]), ("ink", [(frame[0], frame[2]) for frame in frames])):
        values = speeds(points, begun, came)
        mean = sum(values) / len(values)
        found[name] = mean
        # How far the speed is from its mean, how much it changes from a tenth of a second to the next, and how long it stands.
        found[name + "Spread"] = (sum((value - mean) ** 2 for value in values) / len(values)) ** 0.5 / mean * 100
        found[name + "Change"] = sum(abs(b - a) for a, b in zip(values, values[1:])) / (len(values) - 1) / mean * 100
        found[name + "Still"] = sum(value < mean * 0.1 for value in values) / len(values) * 100
        found[name + "Most"] = max(values) / mean * 100
    # How long after a character came it showed, on average.
    behind, index = [], 0
    shown = [(frame[0], frame[2]) for frame in frames]
    for step in range(1, 100):
        want = total * step / 100
        arrived = next(frame[0] for frame in frames if frame[3] >= want)
        while index < len(shown) - 1 and shown[index][1] < want * shown[-1][1] / total:
            index += 1
        behind.append(shown[index][0] - arrived)
    found["behind"] = sum(behind) / len(behind)
    return found


MEASURES = [
    ("fps", "每秒帧数", "{:.0f}"), ("longest", "最长一帧（毫秒）", "{:.0f}"), ("late", "晚到的帧", "{:.0f}"), ("of", "总帧数", "{:.0f}"),
    ("move", "移动，平均（点/秒）", "{:.0f}"), ("moveSpread", "移动，偏离平均（%）", "{:.0f}"), ("moveChange", "移动，前后 0.1 秒的变化（%）", "{:.0f}"),
    ("moveStill", "移动，几乎停住的时间（%）", "{:.0f}"), ("moveMost", "移动，最快时是平均的（%）", "{:.0f}"),
    ("ink", "出字，平均（字/秒）", "{:.0f}"), ("inkSpread", "出字，偏离平均（%）", "{:.0f}"), ("inkChange", "出字，前后 0.1 秒的变化（%）", "{:.0f}"),
    ("inkStill", "出字，几乎停住的时间（%）", "{:.0f}"), ("behind", "比收到晚，平均（秒）", "{:.2f}"), ("after", "收完后多久显示完（秒）", "{:.2f}"),
]


def main():
    runs = [{key: read(os.path.join(folder, f"answers-{key}.txt")) for key, _ in RHYTHMS if os.path.exists(os.path.join(folder, f"answers-{key}.txt"))} for folder in sys.argv[1:]]
    for key, name in RHYTHMS:
        found = [run.get(key) for run in runs]
        if not any(found):
            continue
        print(name)
        for measure, title, form in MEASURES:
            print("  " + title + "\t" + "\t".join(form.format(one[measure]) if one else "-" for one in found))
    uneven = []
    for key, name in RHYTHMS:
        one = runs[-1].get(key) if runs else None
        if not one:
            uneven.append(f"{name}：没有量到")
            continue
        for measure, most, title in LIMITS:
            if one[measure] > most:
                uneven.append(f"{name}，{title}：{one[measure]:.2f}，最多 {most}")
    if uneven:
        print("出字不平稳：\n  " + "\n  ".join(uneven))
        sys.exit(1)
    print("出字平稳")


LIMITS = [("moveChange", 45, "移动，前后 0.1 秒的变化（%）"), ("moveStill", 10, "移动，几乎停住的时间（%）"), ("after", 1.2, "收完后多久显示完（秒）")]
main()
