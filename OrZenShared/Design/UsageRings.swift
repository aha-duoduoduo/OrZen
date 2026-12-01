import CoreGraphics
import Foundation
import OrZenKit

/// An agent's limits as two rings, the Mac's sidebar foot and the phone's menu alike: the shortest
/// window inside, the longest around it (one window alone is the outer ring), each drawn from the
/// top as far round as is left of it, over a track; a window used up is a red ring. The windows are
/// those shown at a glance (`LimitWindow.glance`).
enum UsageRings {
    /// The shorter window's share left, and the longer's, in percent.
    static func shares(_ windows: [LimitWindow]) -> (inner: Double?, outer: Double?) {
        let shown = LimitWindow.glance(windows)
        return (shown.count > 1 ? shown.first?.leftPercent : nil, shown.last?.leftPercent)
    }

    /// Into `rect` of a context whose y runs down.
    static func draw(inner: Double?, outer: Double?, in rect: CGRect, context: CGContext, track: CGColor, fill: CGColor, fail: CGColor) {
        let side = min(rect.width, rect.height)
        let line = side * 0.094
        let center = CGPoint(x: rect.midX, y: rect.midY)
        func ring(_ percent: Double?, radius: CGFloat) {
            guard let percent else { return }
            context.setLineWidth(line)
            context.setStrokeColor(percent <= 0 ? fail : track)
            context.strokeEllipse(in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
            guard percent > 0 else { return }
            let share = max(0.02, min(1, percent / 100))
            context.setLineCap(.round)
            context.setStrokeColor(fill)
            // From the top, clockwise, in a context whose y runs down (a flipped view's, an image's).
            context.addArc(center: center, radius: radius, startAngle: -.pi / 2, endAngle: -.pi / 2 + 2 * .pi * share, clockwise: false)
            context.strokePath()
        }
        ring(outer, radius: side / 2 - line / 2 - side * 0.03)
        ring(inner, radius: side / 2 - line * 2.5 - side * 0.03)
    }

    /// A share, as the locale writes a percentage.
    static func percentText(_ percent: Double) -> String {
        (min(max(percent, 0), 100) / 100).formatted(.percent.precision(.fractionLength(0)))
    }
}
