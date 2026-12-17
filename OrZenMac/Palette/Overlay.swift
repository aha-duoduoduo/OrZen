import AppKit

@MainActor
class OverlayView: NSView {
    /// In the settings window's material, as the user asked (2026-11-12; it was opaque, in its
    /// own color), what it holds on it.
    private let surface = MaterialView(.settings, corners: 16)
    let box = FlippedView()
    private let cast = NSView()
    private let edge = Outline()
    let panelWidth: CGFloat
    var column: ClosedRange<CGFloat>? { didSet { if column != oldValue { needsLayout = true } } }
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

    func panelHeight(room: CGFloat) -> CGFloat { 0 }
    var tallest: CGFloat { 0 }
    func layoutContent() {}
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

    override func mouseDown(with event: NSEvent) {
        if !surface.frame.contains(convert(event.locationInWindow, from: nil)) { close() }
    }

    static let shade: CGFloat = 0.42

    override func draw(_ dirtyRect: NSRect) {
        NSColor.black.withAlphaComponent(Self.shade).setFill()
        dirtyRect.fill()
    }
}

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
