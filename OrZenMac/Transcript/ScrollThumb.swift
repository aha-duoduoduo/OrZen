import AppKit

/// The transcript's own scroll bar, in place of the system's: a line 3 points wide down the right
/// edge, in the gray of the rail's mark for the message being read at the other edge, as the user
/// asked (the system's is 6 points wide, wider under the pointer, in a gray of its own). It shows
/// while the reader scrolls and goes a moment after; under the pointer or dragged it stays and
/// brightens, as the rail's mark pointed at does. It takes the pointer only on the thumb while it
/// shows: the rest of its column is the text's margin.
@MainActor
final class ScrollThumb: NSView {
    /// Dragged to a place: 0 at the top of the text, 1 at its foot.
    var onDrag: ((CGFloat) -> Void)?
    /// Its column at the right edge, where the pointer takes the thumb: wider than it is drawn.
    static let column: CGFloat = 14
    private static let width: CGFloat = 3
    /// From the column's right edge to the thumb's.
    private static let edge: CGFloat = 4
    private static let shortest: CGFloat = 24
    /// How long it stays once the scrolling has stopped.
    private static let stay: TimeInterval = 0.9

    private let thumb = CALayer()
    private var value: CGFloat = 0
    private var share: CGFloat = 1
    private var shown = false
    private var pointerOn = false
    /// Where a drag started: the pointer's height and the place then.
    private var drag: (from: CGFloat, value: CGFloat)?
    private var leaving: Timer?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        thumb.cornerRadius = Self.width / 2
        layer?.addSublayer(thumb)
        alphaValue = 0
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    /// Where the text is, 0 at its top and 1 at its foot, and how much of it shows.
    func set(value: CGFloat, share: CGFloat) {
        guard value != self.value || share != self.share else { return }
        self.value = value
        self.share = share
        place()
        // All of it in sight: nowhere to go.
        if share >= 1 { show(false) }
    }

    /// The reader scrolled: in sight, and out again a moment after the last move.
    func flash() {
        guard share < 1 else { return }
        show(true)
        leaveLater()
    }

    private var thumbRect: CGRect {
        let length = min(bounds.height, max(Self.shortest, bounds.height * share))
        return CGRect(x: bounds.width - Self.edge - Self.width, y: (bounds.height - length) * value, width: Self.width, height: length)
    }

    private func place() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        thumb.frame = thumbRect
        CATransaction.commit()
    }

    override func layout() {
        super.layout()
        place()
        paint()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        paint()
    }

    private func paint() {
        effectiveAppearance.performAsCurrentDrawingAppearance {
            thumb.backgroundColor = (pointerOn || drag != nil ? Theme.t1 : Theme.t2).cgColor
        }
    }

    private func show(_ value: Bool) {
        guard value != shown else { return }
        shown = value
        if !value { leaving?.invalidate() }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = value ? 0.12 : 0.3
            animator().alphaValue = value ? 1 : 0
        }
    }

    private func leaveLater() {
        leaving?.invalidate()
        guard !pointerOn, drag == nil else { return }
        leaving = Timer.scheduledTimer(withTimeInterval: Self.stay, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.show(false) }
        }
    }

    // MARK: Pointer

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
    }

    override func mouseEntered(with event: NSEvent) {
        pointerOn = true
        paint()
        if shown { leaving?.invalidate() }
    }

    override func mouseExited(with event: NSEvent) {
        pointerOn = false
        paint()
        if shown { leaveLater() }
    }

    /// The thumb while it shows, across its column and a little past its ends.
    override func hitTest(_ point: NSPoint) -> NSView? {
        guard shown, share < 1, let superview else { return nil }
        let thumb = thumbRect
        let grab = CGRect(x: 0, y: thumb.minY - 4, width: bounds.width, height: thumb.height + 8)
        return grab.contains(convert(point, from: superview)) ? self : nil
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        drag = (convert(event.locationInWindow, from: nil).y, value)
        leaving?.invalidate()
        paint()
    }

    override func mouseDragged(with event: NSEvent) {
        guard let drag else { return }
        let room = bounds.height - thumbRect.height
        guard room > 0 else { return }
        let moved = convert(event.locationInWindow, from: nil).y - drag.from
        onDrag?(min(1, max(0, drag.value + moved / room)))
    }

    override func mouseUp(with event: NSEvent) {
        drag = nil
        paint()
        leaveLater()
    }

    override func isAccessibilityElement() -> Bool { false }
}
