import QuartzCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

enum Shimmer {
    /// On words that wait: a layer's other mask, a fade, is left alone.
    static func show(_ on: Bool, over layer: CALayer) {
        if on { mask(layer); layer.mask?.frame = layer.bounds } else if layer.mask?.animation(forKey: "sweep") != nil { layer.mask = nil }
    }

    static func mask(_ layer: CALayer) {
        guard layer.mask == nil else { return }
        let mask = CAGradientLayer()
        mask.startPoint = CGPoint(x: 0, y: 0.5)
        mask.endPoint = CGPoint(x: 1, y: 0.5)
        mask.colors = [PlatformColor(white: 0, alpha: 0.5).cgColor, PlatformColor.black.cgColor, PlatformColor(white: 0, alpha: 0.5).cgColor]
        mask.locations = [-0.3, -0.15, 0]
        mask.frame = layer.bounds
        layer.mask = mask
        let sweep = CABasicAnimation(keyPath: "locations")
        sweep.fromValue = [-0.3, -0.15, 0]
        sweep.toValue = [1, 1.15, 1.3]
        sweep.duration = 1.8
        sweep.repeatCount = .infinity
        // Otherwise the app leaving the screen takes it off, and the light stands still on return.
        sweep.isRemovedOnCompletion = false
        mask.add(sweep, forKey: "sweep")
    }
}
