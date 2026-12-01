import AppKit
import OrZenKit

/// A small round button with the quote mark after words chosen in the transcript, once the press that chose them lets go:
/// it quotes them in the composer, as the text's menu does. It stays with the words as the text
/// moves under it, and goes when they are no longer chosen, the transcript is scrolled, or typing
/// starts.
final class QuoteChip: PressView {
    /// Round, as the button back to the bottom is, a little smaller: big enough to hit at once.
    static let side: CGFloat = 26

    /// Where it sits, in the table's coordinates: kept there as the transcript moves.
    var place: NSPoint = .zero
    var onHide: (() -> Void)?
    private var typing: Any?

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        setAccessibilityLabel(String(localized: "引用"))
        toolTip = String(localized: "引用")
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        layer?.shadowPath = CGPath(ellipseIn: bounds, transform: nil)
        updateShadow()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateShadow()
    }

    /// Lifted by a soft shadow on the light ground, as the button back to the bottom is.
    private func updateShadow() {
        let light = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .aqua
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = light ? 0.12 : 0
        layer?.shadowRadius = 3
        layer?.shadowOffset = CGSize(width: 0, height: -1)
    }

    override func draw(_ dirtyRect: NSRect) {
        let ring = NSBezierPath(ovalIn: bounds.insetBy(dx: 0.5, dy: 0.5))
        (hovering ? Theme.pick : Theme.floatFill).setFill()
        ring.fill()
        Theme.line.setStroke()
        ring.lineWidth = 1
        ring.stroke()
        if let mark = Symbol.image(StepSymbols.quote, size: 12, weight: .medium, color: hovering ? Theme.t1 : Theme.t2) {
            Symbol.draw(mark, centeredIn: bounds)
        }
    }

    // MARK: Going

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { hide() }
    }

    /// Shown; typing anywhere in the window takes it away. A shortcut, such as copying, does not.
    func show() {
        isHidden = false
        needsDisplay = true
        guard typing == nil else { return }
        typing = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if !event.modifierFlags.contains(.command) { self?.hide() }
            return event
        }
    }

    func hide() {
        if let typing { NSEvent.removeMonitor(typing) }
        typing = nil
        guard !isHidden else { return }
        isHidden = true
        onHide?()
    }
}

extension TranscriptController {
    /// Offers to quote what is chosen in the texts on screen, after where it ends: the last text in
    /// reading order with words chosen, after its last chosen character (not a line's end).
    func offerQuote() {
        let visible = table.rows(in: table.visibleRect)
        var end: (text: TranscriptTextView, index: Int)?
        for index in stride(from: NSMaxRange(visible) - 1, through: visible.location, by: -1) {
            guard let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false),
                  let text = TranscriptSelection.firstText(in: cell) else { continue }
            let chosen = text.selectedRange()
            guard chosen.length > 0 else { continue }
            let words = text.string as NSString
            var last = NSMaxRange(chosen) - 1
            while last > chosen.location, let unit = Unicode.Scalar(words.character(at: last)), CharacterSet.whitespacesAndNewlines.contains(unit) { last -= 1 }
            end = (text, last)
            break
        }
        guard let end, let mark = end.text.characterRect(at: end.index), end.text.quotable() != nil else { return quoteChip.hide() }
        let chip = quoteChip
        let size = NSSize(width: QuoteChip.side, height: QuoteChip.side)
        let at = end.text.convert(mark, to: table)
        let text = end.text.convert(end.text.bounds, to: table)
        // After the last word where nothing follows it on its line; under it where words follow,
        // which it would cover, or where there is no room left on the line.
        var origin = NSPoint(x: at.maxX + 4, y: at.midY - size.height / 2)
        if !end.text.endsLine(at: end.index) || origin.x + size.width > text.maxX + 24 {
            origin = NSPoint(x: min(max(text.minX, at.maxX - size.width / 2), text.maxX - size.width), y: at.maxY + 2)
        }
        // Kept on screen where the passage ends past it.
        let seen = table.visibleRect
        origin.y = min(max(origin.y, seen.minY + insets.top + 4), seen.maxY - insets.bottom - size.height - 4)
        chip.place = origin
        chip.frame.size = size
        chip.show()
        placeQuoteChip()
    }

    /// Quotes what is chosen in the composer, as the text's menu does, and lets go of it.
    func quoteChosen() {
        quoteChip.hide()
        let visible = table.rows(in: table.visibleRect)
        let texts = (visible.location..<NSMaxRange(visible)).compactMap { index in
            table.view(atColumn: 0, row: index, makeIfNecessary: false).flatMap(TranscriptSelection.firstText(in:))
        }
        guard let chosen = texts.first(where: { $0.selectedRange().length > 0 }), let passage = chosen.quotable(),
              let actions = chosen.transcriptActions else { return }
        actions.quote(passage)
        selection.clear()
        for text in texts where text.selectedRange().length > 0 { text.setSelectedRange(NSRange(location: text.selectedRange().location, length: 0)) }
    }

    /// Kept at its place in the text as the text moves.
    func placeQuoteChip() {
        guard let chip = existingQuoteChip, !chip.isHidden else { return }
        // As a rect: the scroll view's rows run up, the table's down.
        chip.frame = scrollView.convert(NSRect(origin: chip.place, size: chip.frame.size), from: table)
    }
}
