import AppKit
import OrZenKit

/// The list's scroll view: a pull at its top (`SidebarPull`) may take a scroll before the list does.
final class SidebarScroll: NSScrollView {
    /// True when the scroll was the pull's.
    var onScroll: ((NSEvent) -> Bool)?

    override func scrollWheel(with event: NSEvent) {
        if onScroll?(event) == true { return }
        super.scrollWheel(with: event)
    }
}

/// Pulling the list down at its top with two fingers changes its order, as the phone's list does
/// (`ListPull` there), with its numbers: the list comes down as a scroll view pulled past its end
/// does, less and less; behind it a folder and a clock fade in with the fingers, and a line under
/// the order it is in leans a third of the way toward the other. At the stop the trackpad clicks
/// and the line springs over, the two symbols trading brightness; a let-go there changes the order,
/// the rows moving to their places as the list springs back up and the mark turns half a turn.
/// Back over the stop undoes it; let go before it, the list springs back. The distance is the
/// fingers', not the list's. The list's top moves by its inset, so its fade goes with it. A wheel
/// or a fling never pulls.
@MainActor
final class SidebarPull {
    let stage = PullStage()
    var mark: SidebarMark?
    var order: () -> ListOrder = { .projects }
    var onChange: (() -> Void)?
    private let scroll: NSScrollView
    /// How far the fingers have come down since the list was at its top.
    private var pull: CGFloat = 0
    private var pulling = false
    private var armed = false
    private var settling: Timer?
    /// The list's own space above its first row.
    static let inset: CGFloat = 8
    /// The fingers' travel to the stop, in the scroll's points.
    static let stop: CGFloat = 80
    /// Back this far over the stop before it is left, so fingers resting on it do not flicker.
    private static let slack: CGFloat = 10
    /// How far the line leans before the stop.
    private static let give: CGFloat = 0.35
    /// The list's travel at which the mark is fully parted, as on the phone.
    private static let markDistance: CGFloat = 40
    /// The spring the list goes back up on: settled in about half a second, without overshoot, as
    /// a scroll view's bounce.
    static let springBack: CGFloat = 2 * .pi / 0.5

    init(scroll: SidebarScroll) {
        self.scroll = scroll
        stage.alphaValue = 0
        scroll.onScroll = { [weak self] event in self?.follow(event) ?? false }
    }

    /// Whether the scroll was the pull's: those that bring the list down from its top, and the
    /// rest of that gesture while it is down.
    private func follow(_ event: NSEvent) -> Bool {
        guard event.hasPreciseScrollingDeltas, event.momentumPhase.isEmpty else { return false }
        switch event.phase {
        case .began:
            pull = 0
            armed = false
            return false
        case .changed:
            if !pulling {
                let atTop = scroll.contentView.bounds.minY <= -scroll.contentInsets.top + 0.5
                guard atTop, event.scrollingDeltaY > 0 else { return false }
                pulling = true
                settling?.invalidate()
                stage.begin(order: order())
            }
            pull = max(0, pull + event.scrollingDeltaY)
            let was = armed
            armed = armed ? pull > Self.stop - Self.slack : pull >= Self.stop
            if armed != was {
                NSHapticFeedbackManager.defaultPerformer.perform(.levelChange, performanceTime: .now)
                stage.lean(armed ? 1 : Self.give, spring: true)
            } else if !armed {
                stage.lean(Self.give * min(1, pull / Self.stop), spring: false)
            }
            stage.alphaValue = min(1, max(0, (pull - 20) / 40))
            let travel = rubber(pull)
            place(travel)
            mark?.pull = min(1, travel / Self.markDistance)
            // Back at the top: the rest of the gesture scrolls the list.
            if pull == 0 { pulling = false }
            return true
        case .ended, .cancelled:
            guard pulling else { return false }
            pulling = false
            let change = armed && event.phase == .ended
            let from = rubber(pull)
            pull = 0
            armed = false
            mark?.pull = 0
            NSAnimationContext.runAnimationGroup { context in
                context.duration = Theme.quickDuration
                stage.animator().alphaValue = 0
            }
            if change {
                // The rows go to their new places and the list springs back up (`rearrange`).
                onChange?()
                mark?.turn()
            } else {
                settle(from: from)
            }
            // The scroll view hears the gesture end.
            return false
        default:
            return false
        }
    }

    /// How far the list comes down for the fingers' `pull`, as a scroll view pulled past its end:
    /// at first a little over half as far, then less and less.
    private func rubber(_ pull: CGFloat) -> CGFloat {
        let height = max(1, scroll.bounds.height)
        return (1 - 1 / (pull * 0.55 / height + 1)) * height
    }

    /// The list `offset` down from its top.
    private func place(_ offset: CGFloat) {
        var insets = scroll.contentInsets
        insets.top = Self.inset + offset
        scroll.contentInsets = insets
        scroll.contentView.setBoundsOrigin(NSPoint(x: 0, y: -insets.top))
        scroll.reflectScrolledClipView(scroll.contentView)
    }

    /// Back up to its top on the spring.
    private func settle(from offset: CGFloat) {
        settling?.invalidate()
        let start = CACurrentMediaTime()
        settling = Timer.scheduledTimer(withTimeInterval: 1 / 120, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.settleStep(from: offset, start: start) }
        }
    }

    /// Critically damped: no overshoot, the speed it starts with dying away.
    private func settleStep(from offset: CGFloat, start: CFTimeInterval) {
        let t = CGFloat(CACurrentMediaTime() - start), w = Self.springBack
        let left = offset * (1 + w * t) * exp(-w * t)
        place(left < 0.25 ? 0 : left)
        guard left < 0.25 else { return }
        settling?.invalidate()
        settling = nil
    }
}

/// What the pull shows behind the list: the two orders as symbols, a line under the one a let-go
/// gives, the one it leans to brightening as the other dims.
@MainActor
final class PullStage: NSView {
    static let height: CGFloat = 44
    private let symbols = [CALayer(), CALayer()]
    private let line = CALayer()
    /// The order the list is in when the pull starts: 0 by project, 1 by time.
    private var listed = 0
    private var amount: CGFloat = 0
    /// The symbols' middles, either side of the panel's.
    private static let apart: CGFloat = 36

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        line.cornerRadius = 1
        for layer in symbols + [line] { self.layer?.addSublayer(layer) }
        for symbol in symbols { symbol.contentsGravity = .center }
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (index, symbol) in symbols.enumerated() { symbol.frame = CGRect(x: x(index) - 12, y: 10, width: 24, height: 20) }
        CATransaction.commit()
        paint()
        lean(amount, spring: false)
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        paint()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        paint()
    }

    private func paint() {
        let scale = window?.backingScaleFactor ?? 2
        effectiveAppearance.performAsCurrentDrawingAppearance {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            for (symbol, name) in zip(symbols, ["folder", "clock"]) {
                symbol.contents = Symbol.image(name, size: SidebarTop.size(of: name), color: Theme.t1)?.layerContents(forContentsScale: scale)
                symbol.contentsScale = scale
            }
            line.backgroundColor = Theme.t1.cgColor
            CATransaction.commit()
        }
    }

    private func x(_ index: Int) -> CGFloat { bounds.midX + (index == 0 ? -1 : 1) * Self.apart }

    /// A pull starts from the order the list is in.
    func begin(order: ListOrder) {
        listed = order == .projects ? 0 : 1
        lean(0, spring: false)
    }

    /// The line `amount` of the way from the list's order to the other, which brightens as much:
    /// following the fingers, or springing over at the stop with a little bounce.
    func lean(_ amount: CGFloat, spring: Bool) {
        self.amount = amount
        let lineX = x(listed) + (x(1 - listed) - x(listed)) * amount
        let values: [(CALayer, String, Any)] = [
            (line, "position", NSValue(point: NSPoint(x: lineX, y: 35))),
            (symbols[listed], "opacity", Float(1 - 0.6 * amount)),
            (symbols[1 - listed], "opacity", Float(0.4 + 0.6 * amount)),
        ]
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        line.bounds = CGRect(x: 0, y: 0, width: 16, height: 2)
        for (layer, key, value) in values {
            if spring {
                let move = CASpringAnimation(perceptualDuration: 0.3, bounce: 0.2)
                move.keyPath = key
                move.fromValue = layer.presentation()?.value(forKeyPath: key) ?? layer.value(forKeyPath: key)
                move.toValue = value
                move.duration = move.settlingDuration
                layer.add(move, forKey: key)
            }
            layer.setValue(value, forKeyPath: key)
        }
        CATransaction.commit()
    }
}
