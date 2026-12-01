import QuartzCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// A running conversation's dot breathing: its light going down and back up, slowly, every dot in
/// step wherever it shows, so several running read as one rhythm. With less motion asked for, it
/// holds still, halfway.
@MainActor
enum Breath {
    static let period: CFTimeInterval = 2.4
    private static let key = "breath"

    /// Whether less motion is asked for.
    static var still: Bool {
        #if os(macOS)
        NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        #else
        UIAccessibility.isReduceMotionEnabled
        #endif
    }

    static func start(_ layer: CALayer) {
        guard layer.animation(forKey: key) == nil else { return }
        if still {
            layer.opacity = 0.6
            return
        }
        let animation = CABasicAnimation(keyPath: "opacity")
        animation.fromValue = 1
        animation.toValue = 0.3
        animation.duration = period / 2
        animation.autoreverses = true
        animation.repeatCount = .infinity
        animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        animation.isRemovedOnCompletion = false
        // Every breath counted from the same moment, so a dot joining later takes up the rhythm
        // where the others are.
        let now = CACurrentMediaTime()
        animation.beginTime = now - now.truncatingRemainder(dividingBy: period)
        layer.add(animation, forKey: key)
    }

    static func stop(_ layer: CALayer) {
        layer.removeAnimation(forKey: key)
    }
}
