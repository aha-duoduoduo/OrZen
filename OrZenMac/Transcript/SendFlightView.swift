import AppKit
import OrZenKit

@MainActor
final class SendFlightView: NSView {
    private let flight: SendFlight
    private let fill = CALayer()
    private let old = CALayer()
    private let new = CALayer()
    private var link: CADisplayLink?
    /// The transcript shown now, asked at every frame: the conversation may open meanwhile.
    private let transcript: () -> TranscriptController?
    private var row: String?
    private weak var holding: TranscriptController?
    private var cancelled = false
    private var shown: (() -> Void)?

    override var isFlipped: Bool { true }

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

    func land(on row: String?) {
        if let row { self.row = row } else { cancelled = true }
    }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    @objc private func frame(_ link: CADisplayLink) { step(at: link.targetTimestamp) }

    private func step(at now: CFTimeInterval) {
        guard let parent = superview else { return finish() }
        if cancelled || flight.gaveUp(at: now) { return fadeAway() }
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

    private static func picture(of view: NSView) -> NSImage? {
        guard view.bounds.width > 0, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: rep)
        let image = NSImage(size: view.bounds.size)
        image.addRepresentation(rep)
        return image
    }
}

extension TranscriptController {
    func flyingBubble() -> BubbleCell? {
        guard let flying, let index = index(of: flying) else { return nil }
        return table.view(atColumn: 0, row: index + 1, makeIfNecessary: false) as? BubbleCell
    }

    func holdFlying() {
        let visible = table.rows(in: table.visibleRect)
        for index in visible.location..<NSMaxRange(visible) where index > 0 && index <= rows.count {
            if let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? BubbleCell { cell.held = rows[index - 1].id == flying }
        }
    }
}
