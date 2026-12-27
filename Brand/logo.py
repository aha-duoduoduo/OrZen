"""Builds the OrZen mark (一隙) and the app icon layers from a few numbers.

The mark is a squircle parted once by a soft S: two equal halves (or) and the empty path between
them (Zen). The S is symmetric about the centre, so each half is the other turned half a turn.

    uv run --with shapely python Brand/logo.py

writes the marks into Brand/ and the layers into OrZenShared/AppIcon.icon/Assets/. The outlines are
worked out as polygons, then fitted with a few cubic Béziers so the files stay small and editable.
"""
import math
import os

from shapely.geometry import LineString, Polygon

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BRAND = os.path.join(ROOT, "Brand")
ICON = os.path.join(ROOT, "OrZenShared", "AppIcon.icon", "Assets")

# Geometry on a 256 canvas, centred at (128, 128).
SIZE = 172            # the squircle's width
EXPONENT = 4.2        # superellipse exponent: 2 is a circle; higher is squarer
CURVE = ((170, 24), (154, 96), (102, 160), (86, 232))  # the S, symmetric about the centre
GAP = 15              # width of the cut
SMALL_GAP = 22        # for 32 px and below, where a thin cut closes up
ICON_GLYPH = 640      # the mark's width on the 1024 icon canvas

COLORS = {"black": "#000000", "white": "#FFFFFF", "ink": "#1C1D21", "paper": "#ECE9E2"}


# ---------- shapes

def squircle(size=SIZE, n=EXPONENT, steps=1440):
    a = size / 2
    pts = []
    for i in range(steps):
        t = 2 * math.pi * i / steps
        c, s = math.cos(t), math.sin(t)
        pts.append((128 + a * math.copysign(abs(c) ** (2 / n), c), 128 + a * math.copysign(abs(s) ** (2 / n), s)))
    return Polygon(pts)


def catmull(points, per=48):
    out = []
    for i in range(len(points) - 1):
        p0, p1, p2 = points[max(i - 1, 0)], points[i], points[i + 1]
        p3 = points[min(i + 2, len(points) - 1)]
        for j in range(per):
            t = j / per
            out.append(tuple(0.5 * (2 * p1[k] + (p2[k] - p0[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t * t
                                    + (3 * p1[k] - p0[k] - 3 * p2[k] + p3[k]) * t ** 3) for k in (0, 1)))
    out.append(points[-1])
    return out


def halves(gap):
    """The squircle minus the S cut: two polygons, the upper-left half first."""
    pts = list(CURVE)
    # carry the S past the squircle's edges along its own direction, so the cut runs right through
    start = (pts[0][0] + (pts[0][0] - pts[1][0]) * 0.6, pts[0][1] - 70)
    end = (pts[-1][0] - (pts[-2][0] - pts[-1][0]) * 0.6, pts[-1][1] + 70)
    cut = LineString(catmull([start] + pts + [end])).buffer(gap / 2, cap_style="flat", quad_segs=32)
    parts = sorted(squircle().difference(cut).geoms, key=lambda p: p.centroid.x)
    return parts


# ---------- fitting (Schneider, "An Algorithm for Automatically Fitting Digitized Curves")

def sub(a, b): return (a[0] - b[0], a[1] - b[1])
def add(a, b): return (a[0] + b[0], a[1] + b[1])
def mul(a, k): return (a[0] * k, a[1] * k)
def dot(a, b): return a[0] * b[0] + a[1] * b[1]
def norm(a):
    d = math.hypot(*a) or 1
    return (a[0] / d, a[1] / d)


def bez(c, t):
    m = 1 - t
    return add(add(mul(c[0], m ** 3), mul(c[1], 3 * m * m * t)), add(mul(c[2], 3 * m * t * t), mul(c[3], t ** 3)))


def bez_d(c, t):
    m = 1 - t
    return add(add(mul(sub(c[1], c[0]), 3 * m * m), mul(sub(c[2], c[1]), 6 * m * t)), mul(sub(c[3], c[2]), 3 * t * t))


def bez_dd(c, t):
    return add(mul(add(sub(c[2], mul(c[1], 2)), c[0]), 6 * (1 - t)), mul(add(sub(c[3], mul(c[2], 2)), c[1]), 6 * t))


def chord_params(p):
    u = [0.0]
    for i in range(1, len(p)):
        u.append(u[-1] + math.hypot(*sub(p[i], p[i - 1])))
    return [x / u[-1] for x in u]


def generate(p, u, t1, t2):
    a = [(mul(t1, 3 * t * (1 - t) ** 2), mul(t2, 3 * t * t * (1 - t))) for t in u]
    c00 = sum(dot(x[0], x[0]) for x in a); c01 = sum(dot(x[0], x[1]) for x in a); c11 = sum(dot(x[1], x[1]) for x in a)
    x0 = x1 = 0.0
    for i, t in enumerate(u):
        tmp = sub(p[i], bez((p[0], p[0], p[-1], p[-1]), t))
        x0 += dot(a[i][0], tmp); x1 += dot(a[i][1], tmp)
    det = c00 * c11 - c01 * c01
    seg = math.hypot(*sub(p[-1], p[0]))
    al, ar = ((x0 * c11 - x1 * c01) / det, (c00 * x1 - c01 * x0) / det) if abs(det) > 1e-12 else (seg / 3, seg / 3)
    if al < 1e-6 * seg or ar < 1e-6 * seg:
        al = ar = seg / 3
    return (p[0], add(p[0], mul(t1, al)), add(p[-1], mul(t2, ar)), p[-1])


def fit(p, t1, t2, tol):
    if len(p) == 2:
        d = math.hypot(*sub(p[1], p[0])) / 3
        return [(p[0], add(p[0], mul(t1, d)), add(p[1], mul(t2, d)), p[1])]
    u = chord_params(p)
    c = generate(p, u, t1, t2)
    for _ in range(8):
        err, split = max((math.hypot(*sub(bez(c, t), q)), i) for i, (q, t) in enumerate(zip(p, u)))
        if err < tol:
            return [c]
        u = [t - dot(sub(bez(c, t), q), bez_d(c, t)) / ((dot(bez_d(c, t), bez_d(c, t)) + dot(sub(bez(c, t), q), bez_dd(c, t))) or 1)
             for q, t in zip(p, u)]
        c = generate(p, u, t1, t2)
    split = max(1, min(len(p) - 2, split))
    tc = norm(sub(p[split - 1], p[split + 1]))
    return fit(p[:split + 1], t1, tc, tol) + fit(p[split:], mul(tc, -1), t2, tol)


def outline(poly, tol=0.04, corner=25):
    """A closed polygon as cubic Béziers, split at its corners."""
    p = list(poly.exterior.coords)[:-1]
    n = len(p)
    turn = lambda i: math.degrees(math.acos(max(-1, min(1, dot(norm(sub(p[i], p[i - 1])), norm(sub(p[(i + 1) % n], p[i])))))))
    corners = [i for i in range(n) if turn(i) > corner]
    curves = []
    for k, i in enumerate(corners):
        j = corners[(k + 1) % len(corners)]
        run = [p[(i + m) % n] for m in range(((j - i) % n) + 1)]
        reach = min(4, len(run) - 1)
        curves += fit(run, norm(sub(run[reach], run[0])), norm(sub(run[-1 - reach], run[-1])), tol)
    return curves


def path(polys, scale=1.0, dx=0.0, dy=0.0):
    f = lambda q: f"{q[0] * scale + dx:.2f} {q[1] * scale + dy:.2f}"
    out = []
    for poly in polys:
        curves = outline(poly)
        out.append(f"M{f(curves[0][0])} " + " ".join(f"C{f(c[1])} {f(c[2])} {f(c[3])}" for c in curves) + " Z")
    return " ".join(out)


# ---------- files

def write(path_, text):
    os.makedirs(os.path.dirname(path_), exist_ok=True)
    with open(path_, "w") as fh:
        fh.write(text)


def mark_svg(d, color, title):
    # cropped to the mark with a little air: the squircle spans 42..214 on the 256 canvas
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="36 36 184 184" width="184" height="184" role="img">'
            f'<title>{title}</title><path fill="{color}" d="{d}"/></svg>\n')


def main():
    parts = halves(GAP)
    d = path(parts)
    for name, color in COLORS.items():
        write(os.path.join(BRAND, f"orzen-mark-{name}.svg"), mark_svg(d, color, "OrZen"))
    write(os.path.join(BRAND, "orzen-mark.svg"), mark_svg(d, "currentColor", "OrZen"))
    write(os.path.join(BRAND, "orzen-mark-small.svg"), mark_svg(path(halves(SMALL_GAP)), "currentColor", "OrZen"))

    # icon layers: each half on the 1024 canvas, white; icon.json gives them their colours
    k = ICON_GLYPH / SIZE
    offset = 512 - 128 * k
    for name, poly in zip(("left", "right"), parts):
        write(os.path.join(ICON, f"{name}.svg"),
              f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">'
              f'<path fill="#FFFFFF" d="{path([poly], k, offset, offset)}"/></svg>\n')


if __name__ == "__main__":
    main()
