"""The window server's side of scripts/mac-cards-hover.sh: `watch <file> <app pid>` notes, until ended,
its processor time and the graphics processor's power and share; `report <probe file> <watch file>`
sums both up for each part of the probe."""
import json, re, statistics, subprocess, sys, time


# The M3's highest graphics clock, MHz, which shares are given in: it slows down when there is little to do.
FULL = 1338


def seconds(pid):
    text = subprocess.run(["ps", "-o", "time=", "-p", pid], capture_output=True, text=True).stdout.strip()
    total = 0.0
    for part in text.replace("-", ":").split(":"):
        total = total * 60 + float(part or 0)
    return total


def drawing(server):
    """Seconds the graphics processor has worked for the window server, at whatever clock."""
    text = subprocess.run(["ioreg", "-r", "-c", "AGXDeviceUserClient", "-w", "0"], capture_output=True, text=True).stdout
    total = 0
    for client in text.split("+-o ")[1:]:
        if f'"pid {server},' in client:
            total += sum(int(spent) for spent in re.findall(r'"accumulatedGPUTime"=(\d+)', client))
    return total / 1e9


def watch(path, app):
    server = next(line.split()[0] for line in subprocess.run(["ps", "-axo", "pid=,comm="], capture_output=True, text=True).stdout.splitlines()
                  if line.endswith("/WindowServer"))
    meter = subprocess.Popen(["macmon", "pipe", "-i", "250"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    with open(path, "w") as out:
        for line in meter.stdout:
            now = json.loads(line)
            print(json.dumps([time.time(), seconds(server), seconds(app), now["gpu_power"], now["gpu_usage"][0], drawing(server)]), file=out, flush=True)


def report(probe, path):
    probe = json.load(open(probe))
    notes = [json.loads(line) for line in open(path)]
    width, height, card_width, card_height = probe["size"]
    print(f"窗口 {width:.0f}×{height:.0f} 点，卡片 {card_width:.0f}×{card_height:.0f} 点，{probe['cards']} 张；", "窗口可见" if probe["visible"] else "窗口被挡住，数字无效")
    print("每段依次是：合成进程的处理器占用、显卡功耗、合成进程用的显卡（按满频折算）、App 的处理器占用、App 帧间隔（中位/99%/最长）、掉帧、主线程最长一次")
    for name in dict.fromkeys(part["name"] for part in probe["parts"]):
        server, app, power, share, gaps, held, dropped, length = [], [], [], [], [], [], 0, 0.0
        for part in (part for part in probe["parts"] if part["name"] == name):
            took = part["end"] - part["start"]
            mine = [note for note in notes if part["wall"] + 0.3 <= note[0] <= part["wall"] + took]
            if len(mine) > 2:
                span = mine[-1][0] - mine[0][0]
                server.append((mine[-1][1] - mine[0][1]) / span * 100)
                app.append((mine[-1][2] - mine[0][2]) / span * 100)
                power += [note[3] for note in mine]
                share.append(sum((b[5] - a[5]) * b[4] for a, b in zip(mine, mine[1:])) / span / FULL * 100)
            frames = [frame for frame in probe["frames"] if part["start"] <= frame <= part["end"]]
            own = [(b - a) * 1000 for a, b in zip(frames, frames[1:])]
            gaps += own
            dropped += sum(round(gap / 16.67) - 1 for gap in own if gap > 25)
            length += took
            held += [ms for start, ms in probe["passes"] if part["start"] <= start <= part["end"]]
        mean = lambda values: statistics.fmean(values) if values else float("nan")
        gaps = sorted(gaps) or [float("nan")]
        print(f"{name:　<10}{mean(server):6.1f}%  {mean(power):6.2f} W  {mean(share):6.1f}%  {mean(app):6.1f}%   "
              f"{gaps[len(gaps) // 2]:5.1f}/{gaps[int(len(gaps) * 0.99)]:5.1f}/{gaps[-1]:5.1f} 毫秒  {dropped}/{length:.0f} 秒  {max(held, default=0):5.1f} 毫秒")


if sys.argv[1] == "watch":
    watch(*sys.argv[2:])
else:
    report(*sys.argv[2:])
