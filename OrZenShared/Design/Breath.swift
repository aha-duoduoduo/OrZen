import QuartzCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

@MainActor
enum Breath {
    static let period: CFTimeInterval = 2.4
    private static let key = "breath"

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
        let now = CACurrentMediaTime()
        animation.beginTime = now - now.truncatingRemainder(dividingBy: period)
        layer.add(animation, forKey: key)
    }

    static func stop(_ layer: CALayer) {
        layer.removeAnimation(forKey: key)
    }
}
