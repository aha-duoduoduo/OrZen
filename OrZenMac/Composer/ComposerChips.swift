import AppKit
import OrZenKit

/// The harness at the composer's left: its mark in a round button that opens the harness panel.
/// The model it runs shows as the field's placeholder; in two rows, faint beside the button.
@MainActor
final class HarnessChip: PressView {
    /// The agent's ID, for its mark.
    var agent: String? { didSet { if agent != oldValue { changed() } } }
    var model = "" { didSet { if model != oldValue { changed() } } }
    /// The model beside the button, when the text has a row of its own.
    var showsModel = false { didSet { if showsModel != oldValue { changed() } } }
    var onOpen: ((NSView) -> Void)?

    private static var iconSize: CGFloat { Theme.scaled(15) }
    private static let gap: CGFloat = 8

    private var title = NSAttributedString()
    private var titleWidth: CGFloat = 0
    private(set) var fittingWidth: CGFloat = Theme.composerControl

    override init(frame: NSRect) {
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { fatalError() }

    private var button: CGRect {
        let side = Theme.composerControl
        return CGRect(x: 0, y: (bounds.height - side) / 2, width: side, height: side)
    }

    func refreshFont() { changed() }

    private func changed() {
        title = LineText.string(model, font: Theme.meta(), color: Theme.t3)
        titleWidth = LineText.width(title)
        fittingWidth = showsModel && !model.isEmpty ? ceil(Theme.composerControl + Self.gap + titleWidth + 4) : Theme.composerControl
        setAccessibilityLabel(model)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let lit = hovering
        (lit ? Theme.sel.blended(withFraction: 0.5, of: Theme.t3) ?? Theme.sel : Theme.sel).setFill()
        NSBezierPath(ovalIn: button).fill()
        if let agent {
            let icon = HarnessIcon.image(agent: agent, size: Self.iconSize, color: lit ? Theme.t1 : Theme.t2)
            icon.draw(in: CGRect(x: button.midX - Self.iconSize / 2, y: button.midY - Self.iconSize / 2, width: Self.iconSize, height: Self.iconSize))
        }
        guard showsModel else { return }
        let x = Theme.composerControl + Self.gap
        LineText.draw(title, width: titleWidth, in: CGRect(x: x, y: 0, width: max(0, bounds.width - x), height: bounds.height))
    }

    override func hoverChanged() { needsDisplay = true }

    override var pressArea: CGRect { button }
    override func press() { onOpen?(self) }
}

/// The reasoning effort in dots, by the send button. It brightens on a soft fill under the
/// pointer, as a button does; a click turns the composer into the effort's bar.
@MainActor
final class EffortWord: PressView {
    var word = "" { didSet { if word != oldValue { needsDisplay = true; setAccessibilityLabel(word) } } }
    var onOpen: (() -> Void)?

    /// With the text's scale, as the words beside it.
    private static var padding: CGFloat { (8 * Theme.fontScale).rounded() }
    static var pitch: CGFloat { 1.5 * Theme.fontScale }

    var fittingWidth: CGFloat { ceil(Self.padding * 2 + DotMatrix.width(word, pitch: Self.pitch)) }

    override init(frame: NSRect) {
        super.init(frame: frame)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        let lit = hovering
        if lit {
            Theme.sel.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
        }
        let height = DotMatrix.height(pitch: Self.pitch)
        DotMatrix.draw(word, at: CGPoint(x: Self.padding, y: round((bounds.height - height) / 2)), pitch: Self.pitch, color: lit ? Theme.t1 : Theme.t2)
    }

    override func hoverChanged() { needsDisplay = true }

    /// Gone under the text, it lets the clicks through.
    override func hitTest(_ point: NSPoint) -> NSView? { alphaValue < 0.05 ? nil : super.hitTest(point) }

    /// Over the text's end, the arrow, as the text leaves it to what is laid over it.
    override func resetCursorRects() { addCursorRect(bounds, cursor: .arrow) }

    override func press() { onOpen?() }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        window?.invalidateCursorRects(for: self)
    }
}

/// Fast mode, for a model that has it: a bolt, outlined and faint when off, filled and bright
/// when on. A click switches it, the bolt giving a small jolt as it comes on.
@MainActor
final class FastToggle: PressView {
    var isOn = false {
        didSet {
            guard isOn != oldValue else { return }
            setAccessibilityValue(isOn ? String(localized: "开") : String(localized: "关"))
            if isOn { jolt() }
            needsDisplay = true
        }
    }
    /// What fast mode costs, in the agent's words, under the pointer.
    var note = "" { didSet { toolTip = String(localized: "快速模式：\(note)") } }
    var onToggle: (() -> Void)?

    static var width: CGFloat { (26 * Theme.fontScale).rounded() }
    private var scale: CGFloat = 1

    override init(frame: NSRect) {
        super.init(frame: frame)
        setAccessibilityLabel(String(localized: "快速模式"))
    }
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        if hovering {
            Theme.sel.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
        }
        let color = isOn ? Theme.t1 : hovering ? Theme.t2 : Theme.t3
        guard let image = Symbol.image(isOn ? "bolt.fill" : "bolt", size: Theme.scaled(12) * scale, weight: .semibold, color: color) else { return }
        Symbol.draw(image, centeredIn: bounds)
    }

    override func hoverChanged() { needsDisplay = true }

    override func hitTest(_ point: NSPoint) -> NSView? { alphaValue < 0.05 ? nil : super.hitTest(point) }

    override func resetCursorRects() { addCursorRect(bounds, cursor: .arrow) }

    override func press() { onToggle?() }
    override func accessibilityRole() -> NSAccessibility.Role? { .checkBox }

    /// Up past its size and back, over a fifth of a second.
    private func jolt() {
        let start = CACurrentMediaTime()
        let link = displayLink(target: JoltStep { [weak self] link in
            guard let self else { return link.invalidate() }
            let t = min(1, (CACurrentMediaTime() - start) / 0.22)
            self.scale = 1 + 0.35 * CGFloat(sin(t * .pi))
            self.needsDisplay = true
            if t >= 1 { self.scale = 1; link.invalidate() }
        }, selector: #selector(JoltStep.step(_:)))
        link.add(to: .main, forMode: .common)
    }
}

/// A display link's target that runs a closure each frame.
@MainActor
private final class JoltStep: NSObject {
    let body: (CADisplayLink) -> Void
    init(_ body: @escaping (CADisplayLink) -> Void) { self.body = body }
    @objc func step(_ link: CADisplayLink) { body(link) }
}
