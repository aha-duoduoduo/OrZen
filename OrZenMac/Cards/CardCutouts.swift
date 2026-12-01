import AppKit

/// How the stack's cards are drawn while they move (`CardStackController`): cards on the move are
/// lifted, with their shadows; once they settle only the front one is, and those under the last
/// that shows draw nothing. While they move, each card's material is cut where a card over it lies,
/// frame by frame, so every card shows as the front one does: the text under it through it, never
/// another card. A card fading in or out cuts nothing, so those under it show through it as it goes.
@MainActor
final class CardCutouts {
    private weak var stack: CardStackController?
    private var turn = 0
    private var ticking: CADisplayLink?

    init(stack: CardStackController) {
        self.stack = stack
    }

    /// The cards lifted while they move, and settled a moment after the last move unless a swipe
    /// still holds the front one.
    func lift(moving: Bool) {
        guard let stack, let deck = stack.deck else { return }
        turn += 1
        let turn = turn
        for (index, card) in deck.cards.enumerated() {
            guard let view = card.view else { continue }
            view.lifted = moving || index == 0
            view.buried = !moving && !stack.tiled && index > CardStackController.behind
        }
        follow(moving)
        guard moving else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { [weak self] in
            guard let self, self.turn == turn, self.stack?.swipe == nil else { return }
            self.lift(moving: false)
        }
    }

    /// Cuts each card's material where a card over it lies, as they show now.
    func cutOut() {
        guard let stack, let deck = stack.deck else { return }
        let shown = deck.cards.compactMap { card -> (view: CardView, frame: CGRect, z: CGFloat, whole: Bool)? in
            guard let view = card.view, view.superview === stack.view, let layer = view.layer else { return nil }
            let now = layer.presentation() ?? layer
            return (view, frameInStack(of: view, shown: now), layer.zPosition, now.opacity > 0.99)
        }
        for card in shown {
            guard !stack.tiled else {
                card.view.cutouts = []
                continue
            }
            let scale = card.frame.width / max(1, card.view.bounds.width)
            card.view.cutouts = shown.filter { $0.whole && $0.z > card.z && $0.frame.intersects(card.frame) }.map { over in
                CGRect(x: (over.frame.minX - card.frame.minX) / scale, y: (over.frame.minY - card.frame.minY) / scale,
                       width: over.frame.width / scale, height: over.frame.height / scale)
            }
        }
    }

    /// Where a card shows now, in the stack's coordinates: its layer's frame as it is drawn.
    private func frameInStack(of view: CardView, shown: CALayer) -> CGRect {
        guard let model = view.layer, let stack else { return view.frame }
        let frame = shown.frame
        // The stack's layer runs down as the view does, or up from the foot.
        guard abs(model.frame.minY - view.frame.minY) > 0.5 else { return frame }
        return CGRect(x: frame.minX, y: stack.view.bounds.height - frame.maxY, width: frame.width, height: frame.height)
    }

    /// Cutting out every frame while the cards move, once more when they stop.
    private func follow(_ moving: Bool) {
        if moving, ticking == nil, let stack {
            let link = stack.view.displayLink(target: self, selector: #selector(tick))
            link.add(to: .main, forMode: .common)
            ticking = link
        } else if !moving {
            ticking?.invalidate()
            ticking = nil
        }
        cutOut()
    }

    @objc private func tick() { cutOut() }
}
