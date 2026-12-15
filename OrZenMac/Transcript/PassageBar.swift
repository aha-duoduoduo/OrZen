import AppKit

/// What can be done with words chosen in the transcript, under them once the press that chose them
/// lets go: quoted in the composer, or asked about on the side, as the text's menu does and the
/// phone's says it. It stays with the words as the text moves under it, and goes when they are no
/// longer chosen, the transcript is scrolled, or typing starts.
final class PassageBar: NSView {
    /// Where it sits, in the table's coordinates: kept there as the transcript moves.
    var place: NSPoint = .zero
    var onQuote: (() -> Void)? { get { quote.action } set { quote.action = newValue } }
    var onAside: (() -> Void)? { get { aside.action } set { aside.action = newValue } }
    private var typing: Any?
    private let quote = PassageButton(String(localized: "引用"))
    private let divider = FillView(fill: Theme.line, radius: 0)
    private let aside = PassageButton(String(localized: "旁问"))
    private static let inset: CGFloat = 3

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        for view in [quote, divider, aside] { addSubview(view) }
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    /// A press between its words is not the text's under it.
    override func mouseDown(with event: NSEvent) {}
    override func resetCursorRects() { addCursorRect(bounds, cursor: .arrow) }

    var size: CGSize {
        CGSize(width: quote.width + aside.width + Self.inset * 4 + 1, height: max(28, ceil(Theme.uiSize * 1.5) + 8))
    }

    override func layout() {
        super.layout()
        let inner = bounds.insetBy(dx: Self.inset, dy: Self.inset)
        quote.frame = CGRect(x: inner.minX, y: inner.minY, width: quote.width, height: inner.height)
        divider.frame = CGRect(x: quote.frame.maxX + Self.inset, y: bounds.midY - 7, width: 1, height: 14)
        aside.frame = CGRect(x: divider.frame.maxX + Self.inset, y: inner.minY, width: aside.width, height: inner.height)
        liftOnLight(CGPath(roundedRect: bounds, cornerWidth: bounds.height / 2, cornerHeight: bounds.height / 2, transform: nil))
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsLayout = true
    }

    /// Opaque, as the button back to the bottom is: in glass the text under it showed between its words.
    override func draw(_ dirtyRect: NSRect) {
        let radius = (bounds.height - 1) / 2
        let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: radius, yRadius: radius)
        Theme.floatFill.setFill()
        shape.fill()
        Theme.line.setStroke()
        shape.lineWidth = 1
        shape.stroke()
    }

    // MARK: Going

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { hide() }
    }

    /// Shown; typing anywhere in the window takes it away. A shortcut, such as copying, does not.
    func show() {
        isHidden = false
        alphaValue = 0
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.12
            animator().alphaValue = 1
        }
        guard typing == nil else { return }
        typing = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if !event.modifierFlags.contains(.command) { self?.hide() }
            return event
        }
    }

    func hide() {
        if let typing { NSEvent.removeMonitor(typing) }
        typing = nil
        isHidden = true
    }
}

/// One of the bar's words: a soft fill under the pointer, as the top row's buttons have.
private final class PassageButton: PressView {
    private let title: String
    private var words: NSAttributedString { LineText.string(title, font: Theme.ui(), color: Theme.t1) }
    var width: CGFloat { ceil(LineText.width(words)) + 20 }

    init(_ title: String) {
        self.title = title
        super.init(frame: .zero)
        setAccessibilityLabel(title)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        if hovering {
            Theme.sel.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
        }
        LineText.draw(words, in: bounds.insetBy(dx: 10, dy: 0))
    }
}

extension TranscriptController {
    private func visibleWords() -> [any ChosenWords] {
        let visible = table.rows(in: table.visibleRect)
        return (visible.location..<NSMaxRange(visible)).compactMap { index in
            table.view(atColumn: 0, row: index, makeIfNecessary: false).flatMap(TranscriptSelection.firstWords(in:))
        }
    }

    /// Offers what can be done with the words chosen on screen: under the last of them, or over the
    /// first where the composer is in the way; within the text's column.
    func offerPassageBar() {
        let chosen = visibleWords().compactMap { words in words.chosenEnds().map { (words: words, ends: $0) } }
        guard let first = chosen.first, let last = chosen.last, last.words.quotable() != nil else {
            existingPassageBar?.hide()
            return
        }
        let bar = passageBar, size = bar.size
        let start = first.words.convert(first.ends.first, to: table), end = last.words.convert(last.ends.last, to: table)
        let seen = table.visibleRect, top = seen.minY + insets.top + 4, bottom = seen.maxY - insets.bottom - size.height - 4
        let left = (table.bounds.width - columnWidth) / 2
        var origin = NSPoint(x: end.maxX - size.width / 2, y: end.maxY + 4)
        if origin.y > bottom, start.minY - 4 - size.height >= top {
            origin = NSPoint(x: start.minX, y: start.minY - 4 - size.height)
        }
        // Kept on screen where the passage runs past it at both ends.
        origin.y = min(max(origin.y, top), bottom)
        origin.x = min(max(origin.x, left), left + columnWidth - size.width)
        bar.place = origin
        bar.frame.size = size
        bar.needsLayout = true
        bar.show()
        placePassageBar()
    }

    /// Does what the bar says with the chosen words, and lets go of them.
    func takeChosen(_ action: @escaping (TranscriptActions, String) -> Void) {
        passageBar.hide()
        let texts = visibleWords()
        guard let chosen = texts.first(where: \.hasChosen), let passage = chosen.quotable(),
              let actions = chosen.transcriptActions else { return }
        selection.whole(passage) { [weak self] passage in
            action(actions, passage)
            self?.selection.clear()
            for text in self?.visibleWords() ?? [] where text.hasChosen { text.choose(nil, runsOn: false) }
        }
    }

    /// Kept at its place in the text as the text moves.
    func placePassageBar() {
        guard let bar = existingPassageBar, !bar.isHidden else { return }
        // As a rect: the scroll view's rows run up, the table's down.
        bar.frame = scrollView.convert(NSRect(origin: bar.place, size: bar.frame.size), from: table)
    }
}
