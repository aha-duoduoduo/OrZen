import AppKit

// The pointer and the trackpad over the cards: resizing the front card by its edges, a card behind
// lifting under the pointer, swiping through the stack.
extension CardStackController {
    // MARK: Resizing

    struct ResizeEdges: OptionSet {
        let rawValue: Int
        static let left = ResizeEdges(rawValue: 1)
        static let bottom = ResizeEdges(rawValue: 2)
    }

    /// The front card's left and bottom edges, and their corner, where dragging resizes it.
    func resizeEdges(at point: CGPoint) -> ResizeEdges {
        guard isShown, !tiled, let front = deck?.cards.first?.view, front.superview != nil else { return [] }
        let frame = front.frame
        var edges: ResizeEdges = []
        if abs(point.x - frame.minX) <= 4, point.y >= frame.minY + CardView.headerHeight / 2, point.y <= frame.maxY + 4 { edges.insert(.left) }
        if abs(point.y - frame.maxY) <= 4, point.x >= frame.minX - 4, point.x <= frame.maxX { edges.insert(.bottom) }
        return edges
    }

    var frontFrame: CGRect? { isShown && !tiled ? deck?.cards.first?.view?.frame : nil }

    func beginResize(_ edges: ResizeEdges, at point: CGPoint) {
        let shown = slot(0).size
        resizing = (edges, point, shown)
    }

    func resize(to point: CGPoint) {
        guard let resizing else { return }
        let room = view.bounds.height - Self.inset - slot(0).minY
        if resizing.edges.contains(.left) { size.width = resizing.size.width - (point.x - resizing.start.x) }
        if resizing.edges.contains(.bottom) {
            let height = resizing.size.height + (point.y - resizing.start.y)
            // Close to the window's foot, it reaches the foot again, as the window grows too.
            size.height = height >= room - 12 ? 0 : max(Self.minimumSize.height, height)
        }
        if size.width < Self.minimumSize.width { size.width = Self.minimumSize.width }
        arrange(animated: false)
    }

    func endResize() {
        guard resizing != nil else { return }
        resizing = nil
        size.width = slot(0).width
        UserDefaults.standard.set([Double(size.width), Double(size.height)], forKey: Self.sizeKey)
        arrange(animated: false)
    }

    // MARK: Pointer over the stack

    /// A card behind rises under the pointer until its title shows, saying which it is and that it
    /// can be picked.
    func hover(at point: CGPoint?) {
        guard !tiled else { return }
        let card = point.flatMap { point in
            deck?.cards.dropFirst().prefix(Self.behind).first { card in
                guard let view = card.view, view.superview != nil else { return false }
                return view.frame.contains(point) && deck?.cards.first?.view?.frame.contains(point) == false
            }
        }
        guard card !== hovered else { return }
        hovered = card
        guard resizing == nil, swipe == nil else { return }
        arrange(animated: true)
    }

    // MARK: Swiping

    /// A sideways swipe of two fingers over the cards moves the front card with them: far enough,
    /// it goes to the back, swinging out the way it was thrown, and the next comes forward. Over
    /// what scrolls sideways itself (a page, wide code), the swipe stays with it. Laid out, the
    /// cards scroll up and down instead.
    func scrolled(_ event: NSEvent) -> Bool {
        guard let window = view.window, event.window === window else { return false }
        // The viewer over the window has its own swipes.
        var hit = window.contentView?.hitTest(event.locationInWindow)
        while let view = hit {
            if view is MediaViewer { return false }
            hit = view.superview
        }
        if tiled { return scrollTiles(event) }
        guard event.hasPreciseScrollingDeltas else { return false }
        // The glide after fingers lift belongs to the swipe that ended.
        if !event.momentumPhase.isEmpty { return swipeEnded }
        if event.phase == .began || event.phase == .mayBegin {
            swipeEnded = false
            gesture = nil
        }
        if swipe != nil {
            let finger = event.isDirectionInvertedFromDevice ? event.scrollingDeltaX : -event.scrollingDeltaX
            swipe?.offset += finger
            if event.phase == .ended || event.phase == .cancelled {
                endSwipe()
            } else if let swipe, let front = deck?.cards.first?.view {
                front.setFrameOrigin(CGPoint(x: swipe.base.minX + Self.resisted(swipe.offset), y: swipe.base.minY))
            }
            return true
        }
        // Each gesture is decided once, by its first movement: sideways over the cards is a swipe.
        guard gesture == nil, event.phase == .began || event.phase == .changed,
              event.scrollingDeltaX != 0 || event.scrollingDeltaY != 0 else { return false }
        gesture = false
        guard isShown, let deck, deck.cards.count > 1, abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) * 1.5 else { return false }
        let point = view.convert(event.locationInWindow, from: nil)
        let over = deck.cards.prefix(Self.behind + 1).contains { $0.view?.frame.contains(point) == true }
        guard over, !scrollsSideways(window.contentView?.hitTest(event.locationInWindow)) else { return false }
        gesture = true
        swipe = (0, slot(0))
        cutouts.lift(moving: true)
        return scrolled(event)
    }

    private func endSwipe() {
        guard let swipe else { return }
        self.swipe = nil
        swipeEnded = true
        // Either way the front card is thrown to the back, the way the fingers threw it.
        if abs(swipe.offset) > 60 {
            next(side: swipe.offset < 0 ? -1 : 1)
        } else {
            arrange(animated: true)
        }
    }

    /// The card follows the fingers, less and less the further it goes.
    private static func resisted(_ offset: CGFloat) -> CGFloat {
        let free: CGFloat = 90
        guard abs(offset) > free else { return offset }
        return (offset < 0 ? -1 : 1) * (free + (abs(offset) - free) * 0.35)
    }

    private func scrollsSideways(_ view: NSView?) -> Bool {
        var current = view
        while let next = current {
            if String(describing: type(of: next)).hasPrefix("WK") { return true }
            if let scroll = next as? NSScrollView, scroll.hasHorizontalScroller,
               (scroll.documentView?.frame.width ?? 0) > scroll.contentSize.width + 1 { return true }
            if next === self.view { return false }
            current = next.superview
        }
        return false
    }
}

/// The stack's view, over the whole window: only the cards, and the front card's edges where
/// dragging resizes it, take the pointer; everywhere else it falls through to the conversation.
@MainActor
final class CardStackView: NSView {
    weak var controller: CardStackController?

    override init(frame: NSRect) {
        super.init(frame: frame)
        // A layer of its own, to clip the tiles to their room.
        wantsLayer = true
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func layout() {
        super.layout()
        controller?.layoutCards()
    }

    /// The cards moved: the resize cursors follow. A card behind names itself by rising under the
    /// pointer to show its title, so it has no tooltip (2026-11-30).
    func placed() {
        window?.invalidateCursorRects(for: self)
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard let controller else { return nil }
        let local = convert(point, from: superview)
        if !controller.resizeEdges(at: local).isEmpty { return self }
        // The front card first, then those behind, as they lie.
        let cards = subviews.compactMap { $0 as? CardView }.filter { !$0.isHidden && $0.alphaValue > 0 }
            .sorted { $0.depth < $1.depth }
        for card in cards { if let hit = card.hitTest(local) { return hit } }
        return nil
    }

    override func resetCursorRects() {
        guard let frame = controller?.frontFrame else { return }
        let header = CardView.headerHeight / 2
        addCursorRect(CGRect(x: frame.minX - 4, y: frame.minY + header, width: 8, height: frame.height - header - 4), cursor: .resizeLeftRight)
        addCursorRect(CGRect(x: frame.minX + 4, y: frame.maxY - 4, width: frame.width - 4, height: 8), cursor: .resizeUpDown)
        addCursorRect(CGRect(x: frame.minX - 4, y: frame.maxY - 4, width: 8, height: 8),
                      cursor: NSCursor.frameResize(position: .bottomLeft, directions: .all))
    }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard let controller, !controller.resizeEdges(at: point).isEmpty else { return }
        controller.beginResize(controller.resizeEdges(at: point), at: point)
    }

    override func mouseDragged(with event: NSEvent) { controller?.resize(to: convert(event.locationInWindow, from: nil)) }
    override func mouseUp(with event: NSEvent) { controller?.endResize() }

    private var pointerArea: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        // Added once, following the visible rect by itself.
        guard pointerArea == nil else { return }
        let area = NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(area)
        pointerArea = area
    }

    override func mouseMoved(with event: NSEvent) { controller?.hover(at: convert(event.locationInWindow, from: nil)) }
    override func mouseExited(with event: NSEvent) { controller?.hover(at: nil) }
}
