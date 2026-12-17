import QuartzCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

enum Rewrite {
    static let duration: CFTimeInterval = 0.8
    static let edge: CGFloat = 36

    private static func line(_ progress: CGFloat, height: CGFloat) -> CGFloat { -edge + progress * (height + edge * 2) }

    /// `layer` lies `offset` from the top of a passage `height` tall; `topDown` when its own y runs
    /// down. `showing`: new words, seen above the edge; otherwise old ones, seen below it.
    static func wipe(_ layer: CALayer, offset: CGFloat, height: CGFloat, showing: Bool, topDown: Bool,
                     delay: CFTimeInterval = 0, completion: (() -> Void)? = nil) {
        let own = max(1, layer.bounds.height)
        // The new words fade in above the line, the old ones out below it: the two never overlap.
        func locations(_ progress: CGFloat) -> [NSNumber] {
            let at = (line(progress, height: height) - offset) / own
            let span = edge / own
            return (showing ? [at - span, at] : [at, at + span]).map { NSNumber(value: Double(topDown ? $0 : 1 - $0)) }
        }
        let mask = CAGradientLayer()
        mask.frame = layer.bounds
        let seen = PlatformColor.black.cgColor, hidden = PlatformColor.clear.cgColor
        let colors = showing ? [seen, hidden] : [hidden, seen]
        mask.colors = topDown ? colors : colors.reversed()
        mask.startPoint = CGPoint(x: 0.5, y: 0)
        mask.endPoint = CGPoint(x: 0.5, y: 1)
        let from = locations(0), to = locations(1)
        mask.locations = topDown ? to : to.reversed()
        let sweep = CABasicAnimation(keyPath: "locations")
        sweep.fromValue = topDown ? from : from.reversed()
        sweep.toValue = topDown ? to : to.reversed()
        sweep.duration = duration
        sweep.beginTime = CACurrentMediaTime() + delay
        sweep.fillMode = .backwards
        sweep.timingFunction = CAMediaTimingFunction(name: .linear)
        CATransaction.begin()
        CATransaction.setCompletionBlock {
            if layer.mask === mask { layer.mask = nil }
            completion?()
        }
        layer.mask = mask
        mask.add(sweep, forKey: "rewrite")
        CATransaction.commit()
    }
}
