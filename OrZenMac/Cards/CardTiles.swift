import AppKit

/// The cards laid out at once, the list's first and the others newest first: each the same,
/// smaller, two to a row where the stack's room allows it and one where it is narrow, scrolling up and down when they do not all fit. A click on one
/// stacks them again with it at the front.
extension CardStackController {
    private static let tileGap: CGFloat = 12
    /// Narrower than this, the tiles go one to a row.
    private static let narrowestTile: CGFloat = 170

    @objc func toggleTiles() { setTiled(!tiled) }

    func setTiled(_ on: Bool) {
        guard isShown, deck != nil, on != tiled else { return }
        if on {
            tiled = true
            tileScroll = 0
            hovered = nil
            tile(animated: true)
        } else {
            stack()
            arrange(animated: true)
        }
        onState?()
    }

    /// A tile picked: the cards stack again, the deck turned round to it.
    func pick(_ index: Int) {
        deck?.turn(to: index)
        stack()
        arrange(animated: true)
        onState?()
    }

    /// Back to the stack: every card its full size again, taking the pointer as a card does.
    func stack() {
        tiled = false
        tileScroll = 0
        for card in deck?.cards ?? [] {
            card.view?.picksOnClick = false
            card.view?.scale = 1
        }
        // Tiles scrolled past the room are clipped until they are back in the stack.
        let turn = tileTurn + 1
        tileTurn = turn
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self, self.tileTurn == turn, !self.tiled else { return }
            self.clip(to: nil)
        }
    }

    /// Lays the cards out as tiles, moving there from the stack (or from where they are) along
    /// springs, one a moment after another.
    func tile(animated: Bool) {
        guard let deck else { return }
        tileTurn += 1
        let layout = tileLayout()
        for (index, card) in tileOrder.enumerated() {
            let view = cardView(card)
            if view.superview == nil {
                view.frame = layout.frames[index]
                CardMotion.set(view, alpha: 1)
                self.view.addSubview(view)
            }
            view.picksOnClick = true
            view.setDepth(0, peek: nil, animated: animated)
            // Nothing lies under a tile: a shadow would only darken the gaps between them.
            view.lifted = false
            view.buried = false
            view.cutouts = []
            view.layer?.zPosition = Self.z(index)
            view.scale = layout.scale
            if animated { CardMotion.move(view, to: layout.frames[index], delay: 0.025 * Double(index)) } else { view.frame = layout.frames[index] }
            attach(card, animated: animated, after: 0.1)
        }
        clip(to: tileRoom)
        (view as? CardStackView)?.placed()
    }

    /// Where the tiles lie: the room the stack takes, from under the top row to the window's foot.
    var tileRoom: CGRect {
        let front = slot(0)
        return CGRect(x: front.minX, y: Theme.topBar, width: view.bounds.width - Self.inset - front.minX,
                      height: view.bounds.height - Self.inset - Theme.topBar)
    }

    /// Each card's tile in the order laid out (`tileOrder`), row by row; the share of a card's size they show it
    /// at; how far down they reach.
    func tileLayout() -> (frames: [CGRect], scale: CGFloat, height: CGFloat) {
        let room = tileRoom
        let card = slot(0).size
        let count = deck?.cards.count ?? 0
        let columns = (room.width - Self.tileGap) / 2 >= Self.narrowestTile ? 2 : 1
        let width = (room.width - Self.tileGap * CGFloat(columns - 1)) / CGFloat(columns)
        let scale = min(1, width / max(1, card.width))
        let height = card.height * scale
        let frames = (0..<count).map { index in
            CGRect(x: room.minX + CGFloat(index % columns) * (width + Self.tileGap),
                   y: room.minY + CGFloat(index / columns) * (height + Self.tileGap) - tileScroll,
                   width: width, height: height)
        }
        let rows = (count + columns - 1) / columns
        return (frames, scale, CGFloat(rows) * (height + Self.tileGap) - Self.tileGap)
    }

    /// Scrolling over the tiles moves them up and down, as far as there are more to see.
    func scrollTiles(_ event: NSEvent) -> Bool {
        let point = view.convert(event.locationInWindow, from: nil)
        guard tileRoom.contains(point) else { return false }
        let limit = max(0, tileLayout().height - tileRoom.height)
        let delta = event.hasPreciseScrollingDeltas ? event.scrollingDeltaY : event.scrollingDeltaY * 10
        let next = min(max(0, tileScroll - delta), limit)
        guard next != tileScroll else { return true }
        tileScroll = next
        tile(animated: false)
        return true
    }

    /// Nothing of the cards shows outside `room`: tiles scrolled up stay under the top row.
    private func clip(to room: CGRect?) {
        guard let layer = view.layer else { return }
        guard let room else { return layer.mask = nil }
        let mask = layer.mask ?? CALayer()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        mask.backgroundColor = NSColor.black.cgColor
        mask.frame = room
        layer.mask = mask
        CATransaction.commit()
    }
}
