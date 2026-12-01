import CoreGraphics
import Foundation

/// A path from SVG path data: the marks drawn in code, and projects' SVG logos (`SVGMark`). It
/// reads the whole syntax: every command, absolute (upper case) and relative (lower case), a
/// command's numbers repeating for several segments, and numbers run together as SVG allows
/// (“-56.5-23.5”, “.5.5”, an arc's flags written “01”).
enum VectorPath {
    static func parse(_ data: String) -> CGPath {
        let path = CGMutablePath()
        var reader = Reader(bytes: Array(data.utf8))
        var current = CGPoint.zero, start = CGPoint.zero
        // The last curve's second control, which S reflects; the last quadratic's, which T does.
        var control: CGPoint?, quad: CGPoint?
        var command: UInt8 = 0
        while let next = reader.command(repeating: command) {
            command = next
            let upper = command & ~0x20
            let relative = command != upper
            let from = current
            func point() -> CGPoint? {
                guard let x = reader.number(), let y = reader.number() else { return nil }
                return relative ? CGPoint(x: from.x + x, y: from.y + y) : CGPoint(x: x, y: y)
            }
            func reflected(_ last: CGPoint?) -> CGPoint {
                last.map { CGPoint(x: 2 * from.x - $0.x, y: 2 * from.y - $0.y) } ?? from
            }
            var nextControl: CGPoint?, nextQuad: CGPoint?
            switch upper {
            case UInt8(ascii: "M"):
                guard let to = point() else { return path }
                path.move(to: to)
                current = to
                start = to
                // Pairs after the first are lines.
                command = relative ? UInt8(ascii: "l") : UInt8(ascii: "L")
            case UInt8(ascii: "L"):
                guard let to = point() else { return path }
                path.addLine(to: to)
                current = to
            case UInt8(ascii: "H"):
                guard let x = reader.number() else { return path }
                current.x = relative ? from.x + x : x
                path.addLine(to: current)
            case UInt8(ascii: "V"):
                guard let y = reader.number() else { return path }
                current.y = relative ? from.y + y : y
                path.addLine(to: current)
            case UInt8(ascii: "C"), UInt8(ascii: "S"):
                let first = upper == UInt8(ascii: "C") ? point() : reflected(control)
                guard let first, let second = point(), let to = point() else { return path }
                path.addCurve(to: to, control1: first, control2: second)
                current = to
                nextControl = second
            case UInt8(ascii: "Q"), UInt8(ascii: "T"):
                let middle = upper == UInt8(ascii: "Q") ? point() : reflected(quad)
                guard let middle, let to = point() else { return path }
                path.addQuadCurve(to: to, control: middle)
                current = to
                nextQuad = middle
            case UInt8(ascii: "A"):
                guard let rx = reader.number(), let ry = reader.number(), let rotation = reader.number(),
                      let large = reader.flag(), let sweep = reader.flag(), let to = point() else { return path }
                addArc(path, from: from, to: to, radii: CGSize(width: rx, height: ry), rotation: rotation, large: large, sweep: sweep)
                current = to
            case UInt8(ascii: "Z"):
                path.closeSubpath()
                current = start
            default:
                return path
            }
            control = nextControl
            quad = nextQuad
        }
        return path
    }

    /// An elliptical arc as SVG writes it (by its ends), drawn as cubic curves of at most a quarter
    /// turn each: its center found as the SVG specification does (appendix F.6.5).
    private static func addArc(_ path: CGMutablePath, from: CGPoint, to: CGPoint, radii: CGSize, rotation: CGFloat, large: Bool, sweep: Bool) {
        guard from != to else { return }
        var rx = abs(radii.width), ry = abs(radii.height)
        guard rx > 0, ry > 0 else {
            path.addLine(to: to)
            return
        }
        let phi = rotation * .pi / 180, cosPhi = cos(phi), sinPhi = sin(phi)
        let dx = (from.x - to.x) / 2, dy = (from.y - to.y) / 2
        let x1 = cosPhi * dx + sinPhi * dy, y1 = -sinPhi * dx + cosPhi * dy
        // Radii too small to reach are scaled up until they just do.
        let reach = x1 * x1 / (rx * rx) + y1 * y1 / (ry * ry)
        if reach > 1 {
            rx *= reach.squareRoot()
            ry *= reach.squareRoot()
        }
        let numerator = rx * rx * ry * ry - rx * rx * y1 * y1 - ry * ry * x1 * x1
        let denominator = rx * rx * y1 * y1 + ry * ry * x1 * x1
        var scale = denominator > 0 ? max(0, numerator / denominator).squareRoot() : 0
        if large == sweep { scale = -scale }
        let cx1 = scale * rx * y1 / ry, cy1 = -scale * ry * x1 / rx
        let cx = cosPhi * cx1 - sinPhi * cy1 + (from.x + to.x) / 2
        let cy = sinPhi * cx1 + cosPhi * cy1 + (from.y + to.y) / 2
        func angle(_ ux: CGFloat, _ uy: CGFloat, _ vx: CGFloat, _ vy: CGFloat) -> CGFloat { atan2(ux * vy - uy * vx, ux * vx + uy * vy) }
        let ux = (x1 - cx1) / rx, uy = (y1 - cy1) / ry
        let begin = angle(1, 0, ux, uy)
        var sweepAngle = angle(ux, uy, (-x1 - cx1) / rx, (-y1 - cy1) / ry)
        if !sweep, sweepAngle > 0 { sweepAngle -= 2 * .pi } else if sweep, sweepAngle < 0 { sweepAngle += 2 * .pi }
        let pieces = max(1, Int((abs(sweepAngle) / (.pi / 2) - 1e-7).rounded(.up)))
        let step = sweepAngle / CGFloat(pieces)
        let handle = 4 / 3 * tan(step / 4)
        // A point on the ellipse and its direction there.
        func on(_ t: CGFloat) -> (point: CGPoint, tangent: CGPoint) {
            let x = rx * cos(t), y = ry * sin(t), tx = -rx * sin(t), ty = ry * cos(t)
            return (CGPoint(x: cx + cosPhi * x - sinPhi * y, y: cy + sinPhi * x + cosPhi * y),
                    CGPoint(x: cosPhi * tx - sinPhi * ty, y: sinPhi * tx + cosPhi * ty))
        }
        for index in 0..<pieces {
            let a = on(begin + step * CGFloat(index)), b = on(begin + step * CGFloat(index + 1))
            path.addCurve(to: index == pieces - 1 ? to : b.point,
                          control1: CGPoint(x: a.point.x + handle * a.tangent.x, y: a.point.y + handle * a.tangent.y),
                          control2: CGPoint(x: b.point.x - handle * b.tangent.x, y: b.point.y - handle * b.tangent.y))
        }
    }
}

/// Reads path data a command, a number or a flag at a time.
private struct Reader {
    let bytes: [UInt8]
    var index = 0

    private static let commands = Set("MmLlHhVvCcSsQqTtAaZz".utf8)
    private static let separators = Set(" ,\t\n\r".utf8)

    private mutating func skip() {
        while index < bytes.count, Self.separators.contains(bytes[index]) { index += 1 }
    }

    private func isDigit(_ byte: UInt8) -> Bool { byte >= UInt8(ascii: "0") && byte <= UInt8(ascii: "9") }

    /// The next command: a letter, or the last one again when numbers follow it. Nil at the end,
    /// or where nothing that reads follows.
    mutating func command(repeating last: UInt8) -> UInt8? {
        skip()
        guard index < bytes.count else { return nil }
        let byte = bytes[index]
        if Self.commands.contains(byte) {
            index += 1
            return byte
        }
        let repeatable = last != 0 && last != UInt8(ascii: "Z") && last != UInt8(ascii: "z")
        return repeatable && (isDigit(byte) || byte == UInt8(ascii: "-") || byte == UInt8(ascii: "+") || byte == UInt8(ascii: ".")) ? last : nil
    }

    mutating func number() -> CGFloat? {
        skip()
        let begin = index
        if index < bytes.count, bytes[index] == UInt8(ascii: "-") || bytes[index] == UInt8(ascii: "+") { index += 1 }
        var digits = false, dot = false
        while index < bytes.count {
            if isDigit(bytes[index]) {
                digits = true
            } else if bytes[index] == UInt8(ascii: "."), !dot {
                dot = true
            } else {
                break
            }
            index += 1
        }
        if digits, index < bytes.count, bytes[index] | 0x20 == UInt8(ascii: "e") {
            var next = index + 1
            if next < bytes.count, bytes[next] == UInt8(ascii: "-") || bytes[next] == UInt8(ascii: "+") { next += 1 }
            if next < bytes.count, isDigit(bytes[next]) {
                index = next
                while index < bytes.count, isDigit(bytes[index]) { index += 1 }
            }
        }
        guard digits, let value = Double(String(decoding: bytes[begin..<index], as: UTF8.self)) else {
            index = begin
            return nil
        }
        return CGFloat(value)
    }

    /// An arc's flag: one digit, which may run into what follows.
    mutating func flag() -> Bool? {
        skip()
        guard index < bytes.count, bytes[index] == UInt8(ascii: "0") || bytes[index] == UInt8(ascii: "1") else { return nil }
        defer { index += 1 }
        return bytes[index] == UInt8(ascii: "1")
    }
}
