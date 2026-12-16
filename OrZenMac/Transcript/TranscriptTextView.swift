import AppKit
import OrZenKit

/// A read-only, selectable text view configured like `TextMeasurer`. Lines marked with
/// `TextStyles.tintKey` get their tint behind them across the whole view.
final class TranscriptTextView: NSTextView {
    /// Takes this text's links instead of its window's (`TranscriptActions`): a document's are
    /// written from its own folder.
    var followLink: ((String) -> Void)?
    /// Draws what lies behind the text's lines, under the text's own marks.
    var drawBehind: ((NSRect) -> Void)?
    /// The whole answer this text is part of, as written, to copy at once.
    var answer: (() -> String?)?
    /// The row's text shown, and the laid-out text taken over for it, kept alive while shown:
    /// the view does not hold its container.
    private var shown: MeasuredText?
    private var held: LaidOutText?
    /// The last lines, while an answer comes in at them: drawn over this in a view of their own.
    private var arriving: ArrivingText?
    private lazy var arrivingLines = ArrivingLines()

    /// Shows a row's measured text: taking over the layout the build made, when it made one,
    /// else setting the text, which lays it out here, at the width it was measured at.
    func show(_ measured: MeasuredText?) {
        guard measured !== shown || measured == nil else { return }
        shown = measured
        show(arriving: nil)
        if let laidOut = measured?.take() {
            // Off the last text first: its container, let go while still pointing here, would
            // take the view with it.
            textContainer?.textView = nil
            laidOut.container.textView = self
            held = laidOut
        } else {
            textContainer?.widthTracksTextView = false
            textContainer?.size = CGSize(width: max(1, measured?.width ?? bounds.width), height: .greatestFiniteMagnitude)
            textStorage?.setAttributedString(measured?.text ?? NSAttributedString())
        }
        // A selection in the last text may lie past the end of this one.
        setSelectedRange(NSRange(location: 0, length: 0))
        // Taking over a container does not redraw the view: a reused row the same size as the
        // one it last showed kept that one's text on screen after a fast scroll.
        needsDisplay = true
    }

    /// The words not in full yet, of an answer coming in here; nil when all of it shows.
    func show(arriving words: ArrivingWords?) {
        guard words != nil || arriving != nil, let container = textContainer else { return }
        let was = arriving?.frame.minY
        arriving = words.flatMap { ArrivingText($0, in: container, width: bounds.width) }
        arrivingLines.show(arriving, container, in: self)
        guard was != arriving?.frame.minY else { return }
        let from = min(was ?? .infinity, arriving?.frame.minY ?? .infinity)
        setNeedsDisplay(NSRect(x: 0, y: from, width: bounds.width, height: max(0, bounds.height - from)))
    }

    override func draw(_ rect: NSRect) {
        guard let arriving else { return super.draw(rect) }
        NSGraphicsContext.saveGraphicsState()
        NSRect(x: 0, y: 0, width: bounds.width, height: arriving.frame.minY).clip()
        super.draw(rect)
        NSGraphicsContext.restoreGraphicsState()
    }

    override func clicked(onLink link: Any, at charIndex: Int) {
        // A quote in your message: back to the words it quotes.
        if let words = QuoteLink.parse((link as? URL)?.absoluteString ?? (link as? String) ?? "") {
            transcriptController?.jump(toQuote: words)
            return
        }
        guard let open = followLink ?? transcriptActions.map({ actions in { actions.openLink($0) } }) else { return super.clicked(onLink: link, at: charIndex) }
        open((link as? URL)?.absoluteString ?? (link as? String) ?? "")
    }

    override func drawBackground(in rect: NSRect) {
        super.drawBackground(in: rect)
        drawBehind?(rect)
        guard let storage = textStorage, let layout = layoutManager, let container = textContainer, storage.length > 0 else { return }
        TextDecorations.draw(storage, layout: layout, container: container, origin: textContainerOrigin, width: bounds.width,
                             scale: window?.backingScaleFactor ?? 2, upTo: arriving?.end, in: rect)
        drawMarks(in: rect)
    }

    /// A match of the find bar's query; the current one is stronger.
    private struct Mark: Equatable {
        var range: NSRange
        var current: Bool
    }

    private var marks: [Mark] = [] { didSet { if marks != oldValue { needsDisplay = true } } }

    /// Each match on a rounded mark as tall as its letters, not its line, and a little wider than
    /// them, as the other marks in the app are drawn; not past a Chinese character's edge, which
    /// meets the next one with no room between.
    private func drawMarks(in rect: NSRect) {
        guard !marks.isEmpty, let storage = textStorage, let layout = layoutManager, let container = textContainer else { return }
        let text = storage.string as NSString
        func room(_ glyph: Int) -> CGFloat {
            let unit = text.character(at: layout.characterIndexForGlyph(at: glyph))
            let wide = (0x2E80...0x9FFF).contains(unit) || (0xF900...0xFAFF).contains(unit) || (0xFF00...0xFFEF).contains(unit)
            return wide ? 0 : 1.5
        }
        for mark in marks {
            let glyphs = layout.glyphRange(forCharacterRange: mark.range, actualCharacterRange: nil)
            layout.enumerateLineFragments(forGlyphRange: glyphs) { fragment, _, _, line, _ in
                let part = NSIntersectionRange(line, glyphs)
                guard part.length > 0 else { return }
                let box = layout.boundingRect(forGlyphRange: part, in: container)
                let baseline = fragment.minY + layout.location(forGlyphAt: part.location).y
                let font = storage.attribute(.font, at: layout.characterIndexForGlyph(at: part.location), effectiveRange: nil) as? NSFont ?? Theme.read()
                let left = room(part.location), right = room(NSMaxRange(part) - 1)
                let shape = CGRect(x: box.minX - left, y: baseline - font.ascender - 1.5, width: box.width + left + right, height: font.ascender - font.descender + 3)
                    .offsetBy(dx: self.textContainerOrigin.x, dy: self.textContainerOrigin.y)
                guard shape.intersects(rect) else { return }
                (mark.current ? Theme.findCurrent : Theme.find).setFill()
                NSBezierPath(roundedRect: shape, xRadius: 3, yRadius: 3).fill()
            }
        }
    }

    convenience init() {
        self.init(usingTextLayoutManager: false)
        textContainer?.replaceLayoutManager(ChosenTextLayout())
        isEditable = false
        isSelectable = true
        drawsBackground = false
        isRichText = true
        textContainerInset = .zero
        textContainer?.lineFragmentPadding = 0
        textContainer?.widthTracksTextView = true
        isVerticallyResizable = false
        isHorizontallyResizable = false
        // The line under a link is drawn with the background (`drawBackground`): the font's own
        // sits on the strokes of Chinese characters.
        // Links keep their text's colors: an answer's are its own, a changed file's line has three.
        linkTextAttributes = [.cursor: NSCursor.pointingHand]
    }

    override var acceptsFirstResponder: Bool { true }

    /// The passage chosen across the transcript this text is part of; nil outside a transcript.
    private var transcriptSelection: TranscriptSelection? { transcriptController?.selection }

    /// A press is the transcript's to follow over other rows; a double or triple click, or one on
    /// a link, is the view's own.
    override func mouseDown(with event: NSEvent) {
        let selection = transcriptSelection
        if event.clickCount == 1, !hasLink(at: convert(event.locationInWindow, from: nil)), let selection, selection.track(from: self, event: event) { return }
        selection?.clear()
        super.mouseDown(with: event)
        // A word or a paragraph chosen by a double or triple click.
        if selectedRange().length > 0 {
            selection?.noteLocal(self)
            transcriptController?.offerPassageBar()
        }
    }

    override func selectAll(_ sender: Any?) {
        transcriptSelection?.clear()
        super.selectAll(sender)
        if selectedRange().length > 0 { transcriptSelection?.noteLocal(self) }
    }

    func quotable() -> String? {
        let passage = transcriptSelection?.passage() ?? chosenWords(selectedRange())
        return passage?.isEmpty == false ? passage : nil
    }

    /// Where the character at `index` is, in the view's coordinates.
    func characterRect(at index: Int) -> NSRect? {
        guard let layout = layoutManager, let container = textContainer, let storage = textStorage, index < storage.length else { return nil }
        let glyph = layout.glyphIndexForCharacter(at: index)
        let rect = layout.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container)
        return rect.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y)
    }

    /// A passage over several rows copies whole; within this text, its words: plain text, no
    /// fonts or colors to paste elsewhere.
    override func copy(_ sender: Any?) {
        if transcriptSelection?.copyPassage() == true { return }
        guard let passage = chosenWords(selectedRange()) else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(passage.withoutRoomMark, forType: .string)
    }

    /// Words chosen within this text, a list's entries as Markdown writes them.
    private func chosenWords(_ chosen: NSRange) -> String? {
        guard chosen.length > 0, let storage = textStorage else { return nil }
        return Passage.of(storage, range: chosen)
    }

    /// Where the text's last character is, in the view's coordinates: the empty mark a translate
    /// button sits on.
    func lastCharacterRect() -> NSRect? {
        guard let storage = textStorage, storage.length > 0 else { return nil }
        return characterRect(at: storage.length - 1)
    }

    /// Whether a link is under `point`, in the view's coordinates.
    func hasLink(at point: NSPoint) -> Bool {
        guard let layout = layoutManager, let container = textContainer, let storage = textStorage, storage.length > 0 else { return false }
        let local = NSPoint(x: point.x - textContainerOrigin.x, y: point.y - textContainerOrigin.y)
        let glyph = layout.glyphIndex(for: local, in: container)
        guard layout.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container).contains(local) else { return false }
        return storage.attribute(.link, at: layout.characterIndexForGlyph(at: glyph), effectiveRange: nil) != nil
    }

    /// Marks where `query` occurs, ignoring case and width; the `current`th one stronger, with
    /// the find indicator. Marks sit beside the text, so nothing is laid out again.
    func highlight(_ query: String?, current: Int?) {
        guard let layout = layoutManager, let storage = textStorage else { return }
        let whole = NSRange(location: 0, length: storage.length)
        layout.removeTemporaryAttribute(.foregroundColor, forCharacterRange: whole)
        var found: [Mark] = []
        defer { marks = found }
        guard let query, !query.isEmpty else { return }
        let text = storage.string as NSString
        var search = whole
        while true {
            let range = text.range(of: query, options: [.caseInsensitive, .widthInsensitive], range: search)
            guard range.location != NSNotFound else { break }
            let isCurrent = found.count == current
            found.append(Mark(range: range, current: isCurrent))
            if isCurrent {
                layout.addTemporaryAttribute(.foregroundColor, value: Theme.findCurrentText, forCharacterRange: range)
                DispatchQueue.main.async { [weak self] in self?.showFindIndicator(for: range) }
            }
            search = NSRange(location: NSMaxRange(range), length: whole.length - NSMaxRange(range))
        }
    }

    /// Inside your message, a right-click opens the message's menu rather than the text's. Text
    /// chosen elsewhere can be quoted in the composer, first in the menu, as T3 Code offers.
    override func menu(for event: NSEvent) -> NSMenu? {
        var view = superview
        while let current = view {
            if let bubble = current as? BubbleCell, let menu = bubble.menu(for: event) { return menu }
            view = current.superview
        }
        let selection = transcriptSelection
        if selection?.spansRows != true { selection?.clear(except: self) }
        guard let menu = super.menu(for: event) else { return nil }
        if selection?.spansRows != true, selectedRange().length > 0 { selection?.noteLocal(self) }
        // Text that cannot be edited keeps what reads it: no cutting, pasting, fonts, spelling.
        let editing: Set<Selector> = [#selector(cut(_:)), #selector(paste(_:)), #selector(pasteAsPlainText(_:)), #selector(pasteAsRichText(_:)),
                                      #selector(NSFontManager.orderFrontFontPanel(_:)), #selector(showGuessPanel(_:)), #selector(orderFrontSubstitutionsPanel(_:))]
        for item in menu.items.reversed() where item.action.map(editing.contains) == true
            || item.submenu?.items.contains(where: { $0.action.map(editing.contains) == true }) == true {
            menu.removeItem(item)
        }
        while let first = menu.items.first, first.isSeparatorItem { menu.removeItem(first) }
        while let last = menu.items.last, last.isSeparatorItem { menu.removeItem(last) }
        for index in stride(from: menu.items.count - 1, to: 0, by: -1) where menu.items[index].isSeparatorItem && menu.items[index - 1].isSeparatorItem {
            menu.removeItem(at: index)
        }
        let index = characterIndexForInsertion(at: convert(event.locationInWindow, from: nil))
        let link = textStorage.flatMap { index < $0.length ? $0.attribute(.link, at: index, effectiveRange: nil) : nil }
        // Ours first. A passage over several rows is the transcript's; within this text, the view's own.
        let ours = passageItems(link: link.map { ($0 as? URL)?.absoluteString ?? ($0 as? String) ?? "" }, passage: quotable(), answer: answer?())
        for (index, item) in ours.enumerated() { menu.insertItem(item, at: index) }
        if !ours.isEmpty { menu.insertItem(.separator(), at: ours.count) }
        return menu
    }
}

extension TranscriptTextView: ChosenWords {
    var length: Int { textStorage?.length ?? 0 }
    var hasChosen: Bool { selectedRange().length > 0 }
    func place(at point: NSPoint) -> Int { characterIndexForInsertion(at: point) }

    func choose(_ range: NSRange?, runsOn: Bool) {
        let range = range ?? NSRange(location: 0, length: 0)
        if selectedRange() != range { setSelectedRange(range) }
    }

    /// The last: not a line's end, but the character before it.
    func chosenEnds() -> (first: NSRect, last: NSRect)? {
        let chosen = selectedRange()
        guard chosen.length > 0 else { return nil }
        let words = string as NSString
        var last = NSMaxRange(chosen) - 1
        while last > chosen.location, let unit = Unicode.Scalar(words.character(at: last)), CharacterSet.whitespacesAndNewlines.contains(unit) { last -= 1 }
        guard let start = characterRect(at: chosen.location), let end = characterRect(at: last) else { return nil }
        return (start, end)
    }
}
