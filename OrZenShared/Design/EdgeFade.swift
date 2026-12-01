import QuartzCore

/// Text that scrolls in a box fading out at the edge where more goes on past it, rather than a
/// line cut in half there: the message field, on the Mac and the phone.
enum EdgeFade {
    /// How far the fade reaches into the box, in points.
    static let length: CGFloat = 18

    /// Lays `mask` over a box `height` high, clear at the top over `top` points and at the bottom
    /// over `bottom` (0: that edge stays sharp), easing in so its start cannot be told. `bottomUp`:
    /// the layer's y runs upward, as an unflipped AppKit view's does.
    static func lay(_ mask: CAGradientLayer, height: CGFloat, top: CGFloat, bottom: CGFloat, bottomUp: Bool = false) {
        guard height > 0 else { return }
        let steps = (0...8).map { CGFloat($0) / 8 }
        // Smoothstep: no corner where the fade meets the clear text.
        let ease = { (t: CGFloat) in t * t * (3 - 2 * t) }
        var stops: [(CGFloat, CGFloat)] = []
        if top > 0 { stops += steps.map { ($0 * top / height, ease($0)) } } else { stops.append((0, 1)) }
        if bottom > 0 { stops += steps.reversed().map { (1 - $0 * bottom / height, ease($0)) } } else { stops.append((1, 1)) }
        mask.colors = stops.map { CGColor(gray: 0, alpha: $0.1) }
        mask.locations = stops.map { NSNumber(value: Double($0.0)) }
        mask.startPoint = CGPoint(x: 0.5, y: bottomUp ? 1 : 0)
        mask.endPoint = CGPoint(x: 0.5, y: bottomUp ? 0 : 1)
    }
}
