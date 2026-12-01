import AppKit
import OrZenKit

/// A message sent flies from the composer to its bubble in the conversation (`SendFlight` says
/// where and how much of each): the words as the field had them, the bubble's fill, and the words
/// as the bubble wraps them. It starts as the message is sent, the words waiting in place until it
/// knows the message's row (`land`) and the bubble shows in the transcript shown then: a new
/// conversation's first message flies once the Host has made the conversation and it opens. The
/// bubble waits out of sight until it lands.
@MainActor
final class SendFlightView: NSView {
    private let flight: SendFlight
    private let fill = CALayer()
    private let old = CALayer()
    private let new = CALayer()
    private var link: CADisplayLink?
    /// The transcript shown now, asked at every frame: the conversation may open meanwhile.
    private let transcript: () -> TranscriptController?
    /// The message's row, once known, and the transcript keeping its bubble out of sight.
    private var row: String?
    private weak var holding: TranscriptController?
    private var cancelled = false
    /// Told once, as the bubble shows in the conversation, or as the flight ends without it.
    private var shown: (() -> Void)?

    override var isFlipped: Bool { true }

    /// `words`, at `frame` in `parent`'s coordinates.
    init(words: NSImage, at frame: CGRect, in parent: NSView, transcript: @escaping () -> TranscriptController?, shown: @escaping () -> Void) {
        let padding = Theme.bubblePadding
        flight = SendFlight(source: frame.insetBy(dx: -padding.left, dy: -padding.top), at: CACurrentMediaTime())
        self.transcript = transcript
        self.shown = shown
        super.init(frame: flight.source)
        wantsLayer = true
        layer?.masksToBounds = true
        layer?.cornerRadius = Theme.cardRadius
        layer?.cornerCurve = .continuous
        for part in [fill, new, old] { layer?.addSublayer(part) }
        effectiveAppearance.performAsCurrentDrawingAppearance { fill.backgroundColor = Theme.bubble.cgColor }
        old.contents = words
        old.contentsScale = parent.window?.backingScaleFactor ?? 2
        new.contentsScale = old.contentsScale
        old.frame = CGRect(x: padding.left, y: padding.top, width: words.size.width, height: words.size.height)
        parent.addSubview(self)
        step(at: CACurrentMediaTime())
        let link = displayLink(target: self, selector: #selector(frame(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }
    required init?(coder: NSCoder) { fatalError() }

    /// The message shows by `row` now; nil: it did not go, and the words go.
    func land(on row: String?) {
        if let row { self.row = row } else { cancelled = true }
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    @objc private func frame(_ link: CADisplayLink) { step(at: link.targetTimestamp) }

    private func step(at now: CFTimeInterval) {
        guard let parent = superview else { return finish() }
        if cancelled || flight.gaveUp(at: now) { return fadeAway() }
        // The bubble, where it is now; a picture of its words, once.
        let cell = bubble()
        let target = cell.map { parent.convert($0.bubble.bounds, from: $0.bubble) }
        if cell != nil { tellShown() }
        if new.contents == nil, let cell, let words = Self.picture(of: cell.bubbleWords) {
            new.contents = words
            new.frame = CGRect(origin: cell.bubbleWords.frame.origin, size: words.size)
        }
        let look = flight.look(at: now, bubble: target)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        frame = look.frame
        fill.frame = bounds
        fill.opacity = Float(look.fill)
        old.opacity = Float(look.old)
        new.opacity = Float(look.new)
        CATransaction.commit()
        if flight.isOver(at: now) { finish() }
    }

    /// The message's bubble in the transcript shown, kept out of sight there. The Host's record
    /// taking its row's place, the transcript moves on to it (`flying`), and so does the flight.
    private func bubble() -> BubbleCell? {
        guard let row, let transcript = transcript() else { return nil }
        // Its row, or the record's that took its place before the transcript showed it.
        if transcript.flying == nil, let shown = transcript.index(of: row) != nil ? row : transcript.model?.recordOf[row],
           transcript.index(of: shown) != nil {
            holding?.flying = nil
            transcript.flying = shown
            holding = transcript
        }
        guard transcript === holding, let flying = transcript.flying else { return nil }
        self.row = flying
        return transcript.flyingBubble()
    }

    private func tellShown() {
        shown?()
        shown = nil
    }

    private func finish() {
        tellShown()
        link?.invalidate()
        link = nil
        holding?.flying = nil
        removeFromSuperview()
    }

    private func fadeAway() {
        link?.invalidate()
        link = nil
        holding?.flying = nil
        NSAnimationContext.runAnimationGroup({ $0.duration = 0.15; animator().alphaValue = 0 }, completionHandler: { [weak self] in
            MainActor.assumeIsolated { self?.removeFromSuperview() }
        })
    }

    /// What a view draws, whatever its transparency: the bubble waits out of sight.
    private static func picture(of view: NSView) -> NSImage? {
        guard view.bounds.width > 0, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: rep)
        let image = NSImage(size: view.bounds.size)
        image.addRepresentation(rep)
        return image
    }
}

extension TranscriptController {
    /// The cell of the message flying in, when its row is on screen.
    func flyingBubble() -> BubbleCell? {
        guard let flying, let index = index(of: flying) else { return nil }
        return table.view(atColumn: 0, row: index + 1, makeIfNecessary: false) as? BubbleCell
    }

    /// The flying message's bubble waits out of sight; the others show.
    func holdFlying() {
        let visible = table.rows(in: table.visibleRect)
        for index in visible.location..<NSMaxRange(visible) where index > 0 && index <= rows.count {
            if let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? BubbleCell { cell.held = rows[index - 1].id == flying }
        }
    }
}
