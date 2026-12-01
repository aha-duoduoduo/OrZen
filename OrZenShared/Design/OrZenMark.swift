import CoreGraphics

/// The mark, 一隙: a quiet rounded square split by a soft S (`Brand/orzen-mark.svg`), as its two
/// halves. They mirror each other through the middle, so half a turn leaves the mark as it was.
enum OrZenMark {
    /// Each half's outline, the mark fitted into `rect`.
    static func halves(in rect: CGRect) -> [CGPath] {
        // The SVG's halves, on its 184-unit view box starting at 36.
        let scale = min(rect.width, rect.height) / 184
        func point(_ x: Double, _ y: Double) -> CGPoint {
            CGPoint(x: rect.minX + (x - 36) * scale, y: rect.minY + (y - 36) * scale)
        }
        return outlines.map { outline in
            let path = CGMutablePath()
            var numbers = outline.split(separator: " ").compactMap { Double($0) }
            path.move(to: point(numbers[0], numbers[1]))
            numbers.removeFirst(2)
            while numbers.count >= 6 {
                path.addCurve(to: point(numbers[4], numbers[5]), control1: point(numbers[0], numbers[1]), control2: point(numbers[2], numbers[3]))
                numbers.removeFirst(6)
            }
            path.closeSubpath()
            return path
        }
    }

    /// The middle of the gap between the halves, its ends a little past the square's edges: the
    /// left half's S edge moved right by half the gap, which is 15 wide all along. The first
    /// start's light runs up it (`GapLight`).
    static func gap(in rect: CGRect) -> CGPath {
        let scale = min(rect.width, rect.height) / 184
        func point(_ x: Double, _ y: Double) -> CGPoint {
            CGPoint(x: rect.minX + (x - 36) * scale, y: rect.minY + (y - 36) * scale)
        }
        let path = CGMutablePath()
        path.move(to: point(88.85, 222))
        path.addLine(to: point(88.85, 212.38))
        var numbers = outlines[0].split(separator: " ").compactMap { Double($0) }.dropFirst(2)
        // The left half's S edge is its first six curves, from the bottom to the top.
        for _ in 0..<6 {
            let n = Array(numbers.prefix(6))
            path.addCurve(to: point(n[4] + 7.5, n[5]), control1: point(n[0] + 7.5, n[1]), control2: point(n[2] + 7.5, n[3]))
            numbers = numbers.dropFirst(6)
        }
        path.addLine(to: point(168.4, 34))
        return path
    }

    /// The gap itself, exactly what the halves leave open: the left half's S edge up, across the top
    /// between the halves' corners, the right half's S edge down, and across the bottom. Its ends are
    /// the square's own outline there, so light filling it ends where the mark does.
    static func gapShape(in rect: CGRect) -> CGPath {
        let scale = min(rect.width, rect.height) / 184
        func point(_ x: Double, _ y: Double) -> CGPoint {
            CGPoint(x: rect.minX + (x - 36) * scale, y: rect.minY + (y - 36) * scale)
        }
        let path = CGMutablePath()
        for (index, outline) in outlines.enumerated() {
            var numbers = outline.split(separator: " ").compactMap { Double($0) }
            let start = point(numbers[0], numbers[1])
            if index == 0 { path.move(to: start) } else { path.addLine(to: start) }
            numbers.removeFirst(2)
            // Each half's S edge is its first six curves.
            for _ in 0..<6 {
                path.addCurve(to: point(numbers[4], numbers[5]), control1: point(numbers[0], numbers[1]), control2: point(numbers[2], numbers[3]))
                numbers.removeFirst(6)
            }
        }
        path.closeSubpath()
        return path
    }

    /// Each half as numbers only: the start, then each curve's two controls and its end.
    private static let outlines = [
        "81.35 212.38 83.60 195.62 85.82 178.49 92.48 162.79 94.55 157.92 96.91 153.18 99.90 148.80 106.10 139.74 113.71 131.84 121.38 124.03 125.91 119.42 130.48 114.84 134.79 110.02 139.23 105.04 143.49 99.77 146.66 93.87 154.97 78.36 157.38 59.53 159.69 42.31 149.13 41.91 138.56 42.00 128.00 42.00 118.22 42.00 108.43 41.91 98.66 42.22 89.12 42.53 79.31 43.17 70.18 46.18 48.74 53.24 43.92 70.89 42.56 91.53 41.96 100.67 42.01 109.85 42.00 119.01 42.00 125.64 41.99 132.27 42.00 138.91 42.01 145.43 42.03 151.96 42.26 158.48 42.99 178.26 45.54 199.10 65.73 208.11 70.70 210.33 76.00 211.54 81.35 212.38",
        "174.65 43.62 172.40 60.38 170.18 77.51 163.52 93.21 161.45 98.08 159.09 102.82 156.10 107.20 149.90 116.26 142.29 124.16 134.62 131.97 130.09 136.58 125.52 141.16 121.21 145.98 116.77 150.96 112.51 156.23 109.34 162.13 101.03 177.64 98.62 196.47 96.31 213.69 106.87 214.09 117.44 214.00 128.00 214.00 137.78 214.00 147.57 214.09 157.34 213.78 166.88 213.47 176.69 212.83 185.82 209.82 207.26 202.76 212.08 185.11 213.44 164.47 214.04 155.33 213.99 146.15 214.00 136.99 214.00 130.36 214.01 123.73 214.00 117.09 213.99 110.57 213.97 104.04 213.74 97.52 213.01 77.74 210.46 56.90 190.27 47.89 185.30 45.67 180.00 44.46 174.65 43.62"
    ]
}
