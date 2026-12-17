import CoreGraphics
import Foundation
import OrZenKit

enum UsageRings {
    static func shares(_ windows: [LimitWindow]) -> (inner: Double?, outer: Double?) {
        let shown = LimitWindow.glance(windows)
        return (shown.count > 1 ? shown.first?.leftPercent : nil, shown.last?.leftPercent)
    }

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
            context.addArc(center: center, radius: radius, startAngle: -.pi / 2, endAngle: -.pi / 2 + 2 * .pi * share, clockwise: false)
            context.strokePath()
        }
        ring(outer, radius: side / 2 - line / 2 - side * 0.03)
        ring(inner, radius: side / 2 - line * 2.5 - side * 0.03)
    }

    static func percentText(_ percent: Double) -> String {
        (min(max(percent, 0), 100) / 100).formatted(.percent.precision(.fractionLength(0)))
    }
}
