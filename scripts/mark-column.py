#!/usr/bin/env python3
"""Measures where the marks before a list's rows sit, in a screenshot of the phone's list or the Mac's
sidebar, and reports any whose centre is off its column.

  scripts/mark-column.py <screenshot.png> [--scale 3] [--tolerance 0.5] [--left 0] [--width 160] [--columns N]

A row's mark is what is drawn first from the left on its line, apart from the text after it by a
gap; the marks are put in columns by where their centres fall (the groups' marks one column, the
conversations' another), and a mark more than `--tolerance` points from its column's median is
reported. `--scale` is pixels to a point (3 on the iPhone simulator, 2 on a Retina Mac); `--left`
and `--width` (points) cut the part of the picture to read, as the Mac's sidebar beside a
conversation. A mark off by more than a column's width stands alone in a column of its own, so a
column of one mark is reported as off too, and with `--columns` so is any other number of columns.
Exits 1 when a mark is off.

Each mark's edges are read to a fraction of a pixel from how much of its edge columns it covers, so
two marks drawn the same width at the same place measure the same.
"""
import argparse
import sys

from PIL import Image

# What counts as drawn: this far (of 255) from the line's background.
INK = 40
# Within a mark, parts apart by less than this many points are one mark (a sun's rays, dotted lines).
JOIN = 2.5
# A mark is followed by at least this much space (points) before the text; letters are closer.
GAP = 5
# A mark is at most this wide and between these heights (points): wider is text, taller a button,
# shorter a rule or a button's bars.
WIDEST, SHORTEST, TALLEST = 30, 8, 28
# Marks whose centres are within this many points are one column.
COLUMN = 4


def lines(pixels, width, height):
    """Bands of rows with something drawn in them, and each row's ink by column."""
    ink_rows = []
    for y in range(height):
        row = [pixels[x, y] for x in range(width)]
        # The most common shade: a line of close-set text can cover more than half its row.
        buckets = {}
        for value in row:
            buckets.setdefault(value // 8, []).append(value)
        common = max(buckets.values(), key=len)
        background = sum(common) / len(common)
        ink_rows.append([abs(value - background) for value in row])
    bands, start = [], None
    for y, row in enumerate(ink_rows):
        drawn = max(row) > INK
        if drawn and start is None:
            start = y
        elif not drawn and start is not None:
            bands.append((start, y))
            start = None
    if start is not None:
        bands.append((start, height))
    return bands, ink_rows


def first_mark(band, ink_rows, width, scale):
    top, bottom = band
    if not SHORTEST <= (bottom - top) / scale <= TALLEST:
        return None
    columns = [max(ink_rows[y][x] for y in range(top, bottom)) for x in range(width)]
    drawn = [x for x in range(width) if columns[x] > INK]
    if not drawn:
        return None
    start = end = drawn[0]
    for x in drawn[1:]:
        if (x - end - 1) / scale >= JOIN:
            break
        end = x
    rest = [x for x in drawn if x > end]
    if rest and (rest[0] - end - 1) / scale < GAP:
        return None
    if (end - start + 1) / scale > WIDEST:
        return None
    strongest = max(columns[start:end + 1])
    left = start + 1 - columns[start] / strongest
    right = end + columns[end] / strongest
    return (left + right) / 2 / scale, (top + bottom) / 2 / scale


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("picture")
    parser.add_argument("--scale", type=float, default=3)
    parser.add_argument("--tolerance", type=float, default=0.5)
    parser.add_argument("--left", type=float, default=0)
    parser.add_argument("--width", type=float, default=160)
    parser.add_argument("--columns", type=int)
    args = parser.parse_args()
    image = Image.open(args.picture).convert("L")
    x0 = int(args.left * args.scale)
    image = image.crop((x0, 0, min(image.width, x0 + int(args.width * args.scale)), image.height))
    pixels = image.load()
    bands, ink_rows = lines(pixels, image.width, image.height)
    marks = [m for m in (first_mark(b, ink_rows, image.width, args.scale) for b in bands) if m]
    if not marks:
        print("没找到图标")
        return 1
    marks.sort()
    columns = [[marks[0]]]
    for mark in marks[1:]:
        if mark[0] - columns[-1][-1][0] > COLUMN:
            columns.append([])
        columns[-1].append(mark)
    off = 0
    for number, column in enumerate(columns, 1):
        centres = sorted(m[0] for m in column)
        median = centres[len(centres) // 2]
        alone = "  只有一个图标" if len(column) == 1 else ""
        off += bool(alone)
        print(f"第 {number} 列：{len(column)} 个图标，中心 {median + args.left:.2f} 点{alone}")
        for x, y in sorted(column, key=lambda m: m[1]):
            gap = x - median
            mark = "  偏了" if abs(gap) > args.tolerance else ""
            off += bool(mark)
            print(f"  纵向 {y:7.1f} 点  中心 {x + args.left:7.2f}  差 {gap:+.2f}{mark}")
    print(f"偏差超过 {args.tolerance} 点或单独成列的：{off} 个")
    if args.columns is not None and len(columns) != args.columns:
        print(f"应有 {args.columns} 列，量到 {len(columns)} 列")
        off += 1
    return 1 if off else 0


if __name__ == "__main__":
    sys.exit(main())
