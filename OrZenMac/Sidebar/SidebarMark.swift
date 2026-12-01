import AppKit

/// The OrZen mark (`OrZenMark`) at the sidebar's top, as the phone's list has it (`MarkView`
/// there): quieter at rest, bright under the pointer; as the list is pulled down at its top its
/// halves part along the S, and when a pull changes the order it turns half a turn, which leaves it
/// as it was, and closes.
@MainActor
final class SidebarMark: NSView {
    /// How far the list is pulled, from 0 to 1 at its stop (`SidebarPull`).
    var pull: CGFloat = 0 { didSet { if !isTurning, pull != oldValue { show(animated: false) } } }
    /// Lit, under the pointer.
    var lit = false { didSet { if lit != oldValue { show(animated: true) } } }
    private var isTurning = false
    private let wheel = CALayer()
    private let halves = [CAShapeLayer(), CAShapeLayer()]
    /// How bright it is at rest, as a share of the text's brightness: the quieter text's.
    private static let rest: Float = 0.73

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        for half in halves { wheel.addSublayer(half) }
        layer?.addSublayer(wheel)
        wheel.opacity = Self.rest
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        wheel.frame = bounds
        // The outline is drawn down the page, as the layers of a flipped view count: turned over
        // once more it was the mark's mirror image (2026-11-11).
        for (half, path) in zip(halves, OrZenMark.halves(in: bounds)) {
            half.frame = bounds
            half.path = path
        }
        CATransaction.commit()
        updateColor()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateColor()
    }

    private func updateColor() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            for half in halves { half.fillColor = Theme.t1.cgColor }
        }
    }

    /// Each half out along the S as far as the list is pulled; brighter pulled or lit.
    private func show(animated: Bool) {
        let amount = isTurning ? 1 : pull
        let apart = amount * bounds.width * 0.08
        CATransaction.begin()
        CATransaction.setDisableActions(!animated)
        CATransaction.setAnimationDuration(0.35)
        // Out to each side, as on the phone.
        halves[0].setAffineTransform(CGAffineTransform(translationX: -apart, y: 0))
        halves[1].setAffineTransform(CGAffineTransform(translationX: apart, y: 0))
        wheel.opacity = lit || amount > 0 ? Self.rest + (1 - Self.rest) * Float(max(amount, lit ? 1 : 0)) : Self.rest
        CATransaction.commit()
    }

    /// Opened full, turns half a turn, then closes as far as the list is still pulled.
    func turn() {
        guard !isTurning else { return }
        isTurning = true
        show(animated: true)
        let half = CABasicAnimation(keyPath: "transform.rotation.z")
        half.fromValue = 0
        half.toValue = CGFloat.pi
        half.duration = 0.55
        half.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        // Held at the half turn until it is taken off, which shows the same mark.
        half.fillMode = .forwards
        half.isRemovedOnCompletion = false
        CATransaction.begin()
        CATransaction.setCompletionBlock { [weak self] in
            guard let self else { return }
            wheel.removeAnimation(forKey: "turn")
            isTurning = false
            show(animated: true)
        }
        // About its middle.
        wheel.anchorPoint = CGPoint(x: 0.5, y: 0.5)
        wheel.add(half, forKey: "turn")
        CATransaction.commit()
    }
}
