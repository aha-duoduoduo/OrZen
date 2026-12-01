import AppKit

/// A panel over the whole window: under the top row, centered on the conversation's column, the
/// window dimmed around it; a click outside closes it. The palette and the folder picker.
@MainActor
class OverlayView: NSView {
    /// In the settings window's material, as the user asked (2026-11-12; it was opaque, in its
    /// own color), what it holds on it.
    private let surface = MaterialView(.settings, corners: 16)
    /// What the panel holds, placed by `layoutContent`.
    let box = FlippedView()
    /// The panel's shadow: it floats over the conversation, not on it.
    private let cast = NSView()
    private let edge = Outline()
    let panelWidth: CGFloat
    /// The column it opens over, so it lines up with the conversation, and fits in it; the
    /// whole window until the window says.
    var column: ClosedRange<CGFloat>? { didSet { if column != oldValue { needsLayout = true } } }
    /// Set while it first appears: it settles from a little higher.
    private var rise: CGFloat = 0
    static let below: CGFloat = 120

    init(width: CGFloat) {
        panelWidth = width
        super.init(frame: .zero)
        wantsLayer = true
        surface.contentView = box
        cast.wantsLayer = true
        cast.layer?.shadowColor = NSColor.black.cgColor
        cast.layer?.shadowOpacity = 0.45
        cast.layer?.shadowRadius = 24
        cast.layer?.shadowOffset = CGSize(width: 0, height: -10)
        addSubview(cast)
        addSubview(surface)
        addSubview(edge)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    /// Its height, given the room under its top that keeps a margin at the window's foot.
    func panelHeight(room: CGFloat) -> CGFloat { 0 }
    /// The most it grows to: on a short window it opens nearer the top row, for this much room.
    var tallest: CGFloat { 0 }
    /// Places what the box holds, once the box has its frame.
    func layoutContent() {}
    /// Asks to be closed; whoever showed it takes it away.
    func close() {}

    private func panelFrame() -> CGRect {
        let room = bounds.height - Theme.topBar - 48
        let below = min(Self.below, max(16, room - tallest))
        let height = panelHeight(room: room - below)
        let column = self.column ?? 0...bounds.width
        let width = min(panelWidth, column.upperBound - column.lowerBound - 32)
        let center = (column.lowerBound + column.upperBound) / 2
        let x = min(max(16, floor(center - width / 2)), bounds.width - 16 - width)
        return CGRect(x: x, y: Theme.topBar + below - rise, width: width, height: height)
    }

    override func layout() {
        super.layout()
        let frame = panelFrame()
        surface.frame = frame
        cast.frame = frame
        edge.frame = frame
        cast.layer?.shadowPath = CGPath(roundedRect: cast.bounds, cornerWidth: 16, cornerHeight: 16, transform: nil)
        box.frame = surface.bounds
        layoutContent()
    }

    /// Settles into place from 8 higher as it fades in.
    func appear() {
        rise = 8
        layoutSubtreeIfNeeded()
        rise = 0
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.18
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            let frame = panelFrame()
            surface.animator().frame = frame
            cast.animator().frame = frame
            edge.animator().frame = frame
        }
    }

    /// The dimmed window around the panel closes it.
    override func mouseDown(with event: NSEvent) {
        if !surface.frame.contains(convert(event.locationInWindow, from: nil)) { close() }
    }

    /// How much black the window darkens by around it: enough that the text behind stays out of
    /// the way.
    static let shade: CGFloat = 0.42

    override func draw(_ dirtyRect: NSRect) {
        NSColor.black.withAlphaComponent(Self.shade).setFill()
        dirtyRect.fill()
    }
}

/// A line drawn over what is under it, which takes no clicks.
/// A fine edge says where the panel ends over the dimmed window.
private final class Outline: NSView {
    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
    }
    required init?(coder: NSCoder) { fatalError() }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() {
        layer?.cornerRadius = 16
        layer?.cornerCurve = .continuous
        layer?.borderWidth = 1
        layer?.borderColor = Theme.overlayEdge.cgColor
    }
}
