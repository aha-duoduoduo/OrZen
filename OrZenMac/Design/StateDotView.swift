import AppKit
import SwiftUI

/// A conversation's state as its dot (`StateDot`), in the middle of the view. The same
/// conversation changing state fades to its new dot, and one that asks for a look settles from a
/// little smaller; a view taken over for another conversation changes at once.
final class StateDotView: NSView {
    private let dot = StateDotLayer()
    private var shown: StateDot?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.addSublayer(dot)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override var wantsUpdateLayer: Bool { true }

    /// `glyph`: the conversation's state (`SidebarModel.glyph`).
    func show(_ glyph: Glyph?, changing: Bool = false) {
        let next = StateDot(glyph)
        guard next != shown else { return }
        shown = next
        paint()
        guard changing, window != nil, let next else { return }
        let fade = CATransition()
        fade.type = .fade
        fade.duration = 0.18
        dot.add(fade, forKey: "state")
        guard next.arrives else { return }
        let settle = CASpringAnimation(keyPath: "transform.scale")
        settle.fromValue = 0.6
        settle.toValue = 1
        settle.damping = 24
        settle.stiffness = 280
        settle.duration = settle.settlingDuration
        dot.add(settle, forKey: "settle")
    }

    private func paint() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dot.isHidden = shown == nil
        if let shown {
            effectiveAppearance.performAsCurrentDrawingAppearance { dot.show(shown, color: shown.color.cgColor) }
        }
        CATransaction.commit()
    }

    override func updateLayer() { paint() }

    override func layout() {
        super.layout()
        let d = StateDot.diameter
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        dot.frame = CGRect(x: (bounds.midX - d / 2).rounded(), y: (bounds.midY - d / 2).rounded(), width: d, height: d)
        CATransaction.commit()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { dot.animate() }
    }
}

/// The same dot in SwiftUI.
struct StateDotIcon: NSViewRepresentable {
    var glyph: Glyph
    var size: CGFloat = Theme.iconSize

    func makeNSView(context: Context) -> StateDotView { StateDotView(frame: NSRect(x: 0, y: 0, width: size, height: size)) }
    func updateNSView(_ view: StateDotView, context: Context) { view.show(glyph) }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: StateDotView, context: Context) -> CGSize? { CGSize(width: size, height: size) }
}
