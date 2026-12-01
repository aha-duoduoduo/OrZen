import QuartzCore

/// Around the composer while it listens: its edge glows with the voice, and rings leave the edge
/// and fade, more often and further the louder the voice; in silence one now and then says it is
/// still listening. The composer's shape is given each frame, so the wave follows it as it grows.
final class VoiceWaveLayer: CALayer {
    private let glow = CAShapeLayer()
    /// Everything but the composer: the wave is outside it, the glass stays clear.
    private let outside = CAShapeLayer()
    private var shape: (rect: CGRect, radius: CGFloat) = (.zero, 0)
    private var level: CGFloat = 0
    private var shown: CGFloat = 0
    /// Towards the next ring: one leaves at 1.
    private var due: CGFloat = 1
    private var lastStep: CFTimeInterval = 0
    private var listening = false
    var color: CGColor = CGColor(gray: 1, alpha: 1) {
        didSet {
            glow.strokeColor = color
            glow.shadowColor = color
        }
    }

    override init() {
        super.init()
        glow.fillColor = nil
        // Half of it is under the glass; the other half shows.
        glow.lineWidth = 3
        glow.shadowOffset = .zero
        glow.shadowOpacity = 1
        glow.opacity = 0
        addSublayer(glow)
        outside.fillRule = .evenOdd
        mask = outside
    }

    override init(layer: Any) { super.init(layer: layer) }
    required init?(coder: NSCoder) { fatalError() }

    /// The voice's loudness, 0 to 1.
    func set(level: Float) { self.level = CGFloat(level) }

    /// Listening starts: the edge lights and the first ring goes at once. Stopped, the rings out
    /// finish and the glow fades.
    func set(listening: Bool) {
        self.listening = listening
        if listening {
            due = 1
            lastStep = 0
        } else {
            level = 0
            CATransaction.begin()
            CATransaction.setAnimationDuration(0.45)
            glow.opacity = 0
            CATransaction.commit()
        }
    }

    /// Each frame while shown: the composer's rectangle and corner radius, in this layer's space.
    func step(rect: CGRect, radius: CGFloat, now: CFTimeInterval) {
        shape = (rect, min(radius, min(rect.width, rect.height) / 2))
        let elapsed = lastStep == 0 ? 0 : min(now - lastStep, 0.1)
        lastStep = now
        let edge = Self.path(shape.rect, radius: shape.radius)
        let around = CGMutablePath()
        around.addRect(bounds)
        around.addPath(edge)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        outside.frame = bounds
        outside.path = around
        glow.path = edge
        CATransaction.commit()
        guard listening else { return }
        // Rises fast with the voice, falls back slowly.
        shown += (level - shown) * (level > shown ? 0.5 : 0.12)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        glow.opacity = Float(0.45 + 0.55 * shown)
        glow.shadowRadius = 5 + 11 * shown
        CATransaction.commit()
        due += CGFloat(elapsed) * (0.7 + 2.6 * shown)
        if due >= 1 {
            due = 0
            ring(strength: 0.3 + 0.7 * shown)
        }
    }

    private func ring(strength: CGFloat) {
        let ring = CAShapeLayer()
        ring.fillColor = nil
        ring.strokeColor = color
        ring.lineWidth = 1.5
        ring.shadowColor = color
        ring.shadowOffset = .zero
        ring.shadowRadius = 3
        ring.shadowOpacity = 1
        ring.opacity = 0
        insertSublayer(ring, below: glow)
        let reach = 6 + 18 * strength
        let from = Self.path(shape.rect, radius: shape.radius)
        let to = Self.path(shape.rect.insetBy(dx: -reach, dy: -reach), radius: shape.radius + reach)
        let grow = CABasicAnimation(keyPath: "path")
        grow.fromValue = from
        grow.toValue = to
        grow.timingFunction = CAMediaTimingFunction(name: .easeOut)
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = Float(0.8 * strength)
        fade.toValue = 0
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        let both = CAAnimationGroup()
        both.animations = [grow, fade]
        both.duration = 1.1
        CATransaction.begin()
        CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
        ring.add(both, forKey: "ring")
        CATransaction.commit()
    }

    private static func path(_ rect: CGRect, radius: CGFloat) -> CGPath {
        let corner = max(0, min(radius, min(rect.width, rect.height) / 2))
        return CGPath(roundedRect: rect, cornerWidth: corner, cornerHeight: corner, transform: nil)
    }
}
