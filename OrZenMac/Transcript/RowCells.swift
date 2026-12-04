import AppKit
import OrZenKit
import SwiftUI

/// A transcript row's view. The controller gives it the column rect to draw in; everything is
/// laid out by frame from measured sizes, so nothing moves after the row appears.
class TranscriptCell: NSView {
    /// Marks what the conversation's search found in this row; rows without text ignore it.
    func highlight(_ query: String?, current: Int?) {}

    private var gap: CGFloat = 0
    private var columnWidth: CGFloat = Theme.column
    /// How far a block an item of a list holds is set in, to the item's text.
    private var indent: CGFloat = 0
    override var isFlipped: Bool { true }

    /// Part of a rewound turn: plainly set back, and still read, its quietest words at 3:1.
    var faded = false { didSet { if faded != oldValue { updateAlpha() } } }
    /// Dimmed for its own reason, such as a message waiting in the queue.
    var dim: CGFloat = 1 { didSet { if dim != oldValue { updateAlpha() } } }
    private func updateAlpha() { alphaValue = dim * (faded ? 0.64 : 1) }

    /// The reading column inside this row, centered at the row's current width, so rows stay
    /// aligned with the composer while the window resizes.
    var column: CGRect {
        // On a shrink the old layout can still be on screen. Keep its leading words visible
        // while the right edge gives way, until the background build fits the new width.
        let left = max(0, floor((bounds.width - columnWidth) / 2)) + indent
        return CGRect(x: left, y: gap, width: columnWidth - indent, height: max(0, bounds.height - gap))
    }

    func place(gap: CGFloat, width: CGFloat, indent: CGFloat = 0) {
        guard gap != self.gap || width != columnWidth || indent != self.indent else { return }
        self.gap = gap
        columnWidth = width
        self.indent = indent
        needsLayout = true
        needsDisplay = true
    }

    override func setFrameSize(_ newSize: NSSize) {
        let changed = newSize.width != frame.width
        super.setFrameSize(newSize)
        if changed { needsLayout = true; needsDisplay = true }
    }
}

final class SpacerCell: TranscriptCell {}

/// A block of an answer; a quote's bar is drawn by the text itself, as in your messages.
final class TextCell: TranscriptCell {
    private let text = TranscriptTextView()
    /// At the end of what the agent said in English on its way: it in Chinese, or back. Made for
    /// the first such block: a button in every block, hidden, was a screenful of buttons to make
    /// and lay out each time a transcript made its rows.
    private var translate: NSButton?
    private var onTranslate: (() -> Void)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(text)
    }
    required init?(coder: NSCoder) { fatalError() }

    func setTranslate(_ state: RowTranslate?, action: (() -> Void)?) {
        onTranslate = action
        guard let state else {
            translate?.isHidden = true
            return
        }
        let translate = self.translate ?? makeTranslate()
        translate.isHidden = false
        let look = StepSymbols.translate(state)
        translate.image = look.mark
        translate.toolTip = look.label
        translate.setAccessibilityLabel(look.label)
        needsLayout = true
    }

    private func makeTranslate() -> NSButton {
        let button = NSButton(image: NSImage(), target: self, action: #selector(translateIt))
        button.isBordered = false
        button.imagePosition = .imageOnly
        button.wantsLayer = true
        addSubview(button)
        translate = button
        return button
    }

    @objc private func translateIt() { onTranslate?() }

    /// `answer`: the whole answer the block is part of, to copy at once. `waiting`: being put
    /// into Chinese, a light passing over it until the words arrive.
    func configure(_ measured: MeasuredText?, answer: (() -> String?)?, waiting: Bool = false) {
        text.show(measured)
        text.answer = answer
        setWaiting(waiting)
    }

    func setWaiting(_ waiting: Bool) {
        text.wantsLayer = true
        guard let layer = text.layer else { return }
        if waiting { Shimmer.mask(layer); layer.mask?.frame = layer.bounds } else if layer.mask?.animation(forKey: "sweep") != nil { layer.mask = nil }
    }

    /// Its words, for new ones to fade in.
    var textView: TranscriptTextView { text }

    /// The layer a rewrite masks: the text's own, where its words are.
    var rewriteLayer: CALayer? { text.wantsLayer = true; return text.layer }

    override func highlight(_ query: String?, current: Int?) { text.highlight(query, current: current) }

    override func layout() {
        super.layout()
        text.frame = column
        text.layer?.mask?.frame = text.layer?.bounds ?? .zero
        // On the empty mark after the last word.
        if let translate, !translate.isHidden, let mark = text.lastCharacterRect() {
            let at = text.convert(mark, to: self)
            translate.frame = CGRect(x: at.midX - 12, y: at.midY - 12, width: 24, height: 24)
        }
    }
}

/// One line with an optional glyph: the turn header, a step, a summary, a notice. A line that
/// opens something has a chevron after its text: always for the turn header, on hover and while
/// open for a step; it turns down when open. One that opens only when cut short does neither while
/// its text fits.
final class LineCell: TranscriptCell {
    enum Chevron { case always, onHover }

    private let glyph = GlyphView()
    private let label = NSTextField(labelWithString: "")
    private let chevronView = ChevronView()
    private var glyphSize: CGFloat = 0
    private var indent: CGFloat = 0
    private var textWidth: CGFloat = 0
    private var chevron: Chevron?
    private var opening = LineOpening()
    private var open: Bool { opening.open }
    private var expands = true
    private var hovering = false
    private var shownId: String?
    private var click: (() -> Void)?
    /// The conversation the line names, gone to by the quiet mark after its text.
    private var goTo: (() -> Void)?
    /// Made the first time a line names a conversation, kept hidden on lines that do not.
    private var goToView: IconButton?
    private var opens: Bool { opening.opens(textWidth: textWidth, room: column.maxX - textX) }
    private var onClick: (() -> Void)? { opens ? click : nil }
    private var shownChevron: Chevron? { opens ? chevron : nil }
    /// Where the text starts, after the glyph.
    private var textX: CGFloat { column.minX + indent + (glyphSize > 0 ? max(glyphSize, Theme.stepIcon) + 8 : 0) }

    override init(frame: NSRect) {
        super.init(frame: frame)
        label.lineBreakMode = .byTruncatingTail
        label.maximumNumberOfLines = 1
        label.cell?.truncatesLastVisibleLine = true
        label.wantsLayer = true
        addSubview(glyph)
        addSubview(label)
        addSubview(chevronView)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// `id` names what the row shows, so the chevron turns only when the same line opens or closes.
    func configure(_ string: NSAttributedString, id: String, glyph: Glyph?, glyphSize: CGFloat = Theme.stepIcon, indent: CGFloat = 0,
                   chevron: Chevron? = nil, whenCut: Bool = false, open: Bool = false, shimmer: Bool = false, expands: Bool = true,
                   goTo: (() -> Void)? = nil, onClick: (() -> Void)?) {
        let same = id == shownId
        shownId = id
        self.chevron = chevron
        opening = LineOpening(whenCut: whenCut, open: open, goesTo: goTo != nil)
        self.expands = expands
        self.glyph.glyph = glyph
        self.glyph.isHidden = glyph == nil
        self.glyphSize = glyph == nil ? 0 : glyphSize
        self.indent = indent
        click = onClick
        self.goTo = goTo
        showGoTo(goTo != nil)
        update(string)
        chevronView.isHidden = shownChevron == nil
        chevronView.setOpen(open, animated: same)
        showChevron(animated: same)
        setShimmer(shimmer)
        window?.invalidateCursorRects(for: self)
        updateTrackingAreas()
        needsLayout = true
    }

    private func showGoTo(_ shown: Bool) {
        if shown, goToView == nil {
            let button = IconButton(symbol: "arrow.up.right", size: 9, weight: .semibold, color: Theme.t3)
            button.toolTip = String(localized: "去对话")
            button.setAccessibilityLabel(button.toolTip)
            button.action = { [weak self] in self?.goTo?() }
            addSubview(button)
            goToView = button
        }
        goToView?.isHidden = !shown
    }

    func update(_ string: NSAttributedString) {
        label.attributedStringValue = string
        let width = ceil(string.size().width)
        if width != textWidth {
            textWidth = width
            needsLayout = true
        }
    }

    private func showChevron(animated: Bool) {
        let shown: CGFloat = chevron == .always || open || hovering ? 1 : 0
        guard chevronView.alphaValue != shown else { return }
        if animated {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.12
                chevronView.animator().alphaValue = shown
            }
        } else {
            chevronView.alphaValue = shown
        }
    }

    /// A light passing over the text while the turn runs, drawn by the render server.
    private func setShimmer(_ on: Bool) {
        guard let layer = label.layer else { return }
        if on { Shimmer.mask(layer) } else { layer.mask = nil }
    }

    override func layout() {
        super.layout()
        let line = Theme.metaLine
        if glyphSize > 0 {
            glyph.frame = CGRect(x: column.minX + indent + (Theme.stepIcon - glyphSize) / 2, y: column.minY + (line - glyphSize) / 2,
                                 width: glyphSize, height: glyphSize)
        }
        // A width that cuts the text short, or lets it fit, opens the line or closes it.
        let chevron = shownChevron
        if chevronView.isHidden != (chevron == nil) {
            chevronView.isHidden = chevron == nil
            window?.invalidateCursorRects(for: self)
        }
        var x = textX
        let mark = chevron != nil ? ChevronView.size + 4 : goTo != nil ? LineOpening.goToRoom : 0
        let room = max(0, column.maxX - x - mark)
        // The field draws its text 2 in from its edge; the text lines up with the column's.
        label.frame = CGRect(x: x - 2, y: column.minY, width: min(room, textWidth) + 4, height: line)
        label.layer?.mask?.frame = label.bounds
        chevronView.frame = CGRect(x: x + min(room, textWidth) + 4, y: column.minY + (line - ChevronView.size) / 2,
                                   width: ChevronView.size, height: ChevronView.size)
        if goTo != nil { goToView?.frame = CGRect(x: x + min(room, textWidth) + 2, y: column.minY + (line - 18) / 2, width: 18, height: 18) }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        if chevron == .onHover {
            addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
        }
    }

    override func mouseEntered(with event: NSEvent) { setHovering(true) }
    override func mouseExited(with event: NSEvent) { setHovering(false) }

    private func setHovering(_ value: Bool) {
        guard value != hovering else { return }
        hovering = value
        showChevron(animated: true)
    }

    override func resetCursorRects() {
        if onClick != nil { addCursorRect(label.frame.union(glyph.frame).union(chevronView.frame), cursor: .pointingHand) }
    }

    override func mouseDown(with event: NSEvent) {
        guard let onClick else { return super.mouseDown(with: event) }
        onClick()
    }

    override func isAccessibilityElement() -> Bool { onClick != nil }
    override func accessibilityRole() -> NSAccessibility.Role? { onClick != nil ? .button : nil }
    override func accessibilityLabel() -> String? { label.stringValue }
    override func accessibilityValue() -> Any? { shownChevron == nil || !expands ? nil : (open ? String(localized: "已展开") : String(localized: "已收起")) }
    override func accessibilityPerformPress() -> Bool {
        guard let onClick else { return false }
        onClick()
        return true
    }
}

/// An opened step: its output or its changes in a quiet box under the step's text. A long one
/// shows its first lines, with a line to open the rest.
final class DetailCell: TranscriptCell {
    private let box = FillView(fill: Theme.raise, radius: 8)
    private let text = TranscriptTextView()
    private let more = NSButton()
    /// A thought in English: put into Chinese, or back, from the box's lower right.
    private let translate = NSButton()
    private var textHeight: CGFloat = 0
    private var indent: CGFloat = 0
    private var left = DetailMetrics.padding.left
    private var onOpen: (() -> Void)?
    var onTranslate: (() -> Void)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(box)
        box.addSubview(text)
        more.isBordered = false
        more.alignment = .left
        more.target = self
        more.action = #selector(openAll)
        box.addSubview(more)
        translate.isBordered = false
        translate.wantsLayer = true
        translate.imagePosition = .imageOnly
        // Only its picture shows: without a title, laying it out measures no words.
        translate.title = ""
        translate.target = self
        translate.action = #selector(translateIt)
        box.addSubview(translate)
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ measured: MeasuredText?, indent: CGFloat, left: CGFloat, hiddenLines: Int,
                   translation: (translated: Bool, waiting: Bool)? = nil, onOpen: @escaping () -> Void) {
        translate.isHidden = translation == nil
        if let translation {
            translate.image = StepSymbols.translate(color: translation.translated || translation.waiting ? Theme.t1 : Theme.t3)
            translate.toolTip = translation.translated ? String(localized: "看原文") : String(localized: "翻译")
            text.wantsLayer = true
            if translation.waiting, let layer = text.layer { Shimmer.mask(layer); layer.mask?.frame = layer.bounds } else if text.layer?.mask?.animation(forKey: "sweep") != nil { text.layer?.mask = nil }
        }
        text.show(measured)
        textHeight = measured?.size.height ?? 0
        self.indent = indent
        self.left = left
        self.onOpen = onOpen
        more.isHidden = hiddenLines == 0
        if hiddenLines > 0 {
            more.attributedTitle = TextStyles.plain(String(localized: "展开其余 \(hiddenLines) 行"), font: Theme.meta(), color: Theme.t3, line: Theme.metaLine)
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let padding = DetailMetrics.padding
        box.frame = CGRect(x: column.minX + indent, y: column.minY, width: max(0, column.width - indent), height: column.height)
        text.frame = CGRect(x: 0, y: padding.top, width: box.frame.width, height: textHeight)
        more.frame = CGRect(x: left, y: padding.top + textHeight + 2, width: box.frame.width - left - padding.right, height: Theme.metaLine)
        translate.frame = CGRect(x: box.frame.width - 6 - 24, y: box.frame.height - DetailMetrics.translateRow - 2, width: 24, height: 24)
        text.layer?.mask?.frame = text.layer?.bounds ?? .zero
    }

    /// The layer a rewrite masks: the text's own, where its words are.
    var rewriteLayer: CALayer? { text.wantsLayer = true; return text.layer }

    @objc private func openAll() { onOpen?() }
    @objc private func translateIt() { onTranslate?() }
}

/// A scroll view that lets vertical scrolling through to the transcript.
final class SidewaysScrollView: NSScrollView {
    override func scrollWheel(with event: NSEvent) {
        if abs(event.scrollingDeltaY) > abs(event.scrollingDeltaX) { nextResponder?.scrollWheel(with: event) } else { super.scrollWheel(with: event) }
    }
}

final class CodeCell: TranscriptCell {
    private var header = CodeMetrics.header(nil)
    /// No language to name: no header line, the copy button in the block's corner.
    private var bare = true

    private let box = FillView(fill: Theme.raise, radius: Theme.codeRadius)
    private let language = NSTextField(labelWithString: "")
    private let copy = CodeCopyButton()
    private let scroll = SidewaysScrollView()
    private let text = TranscriptTextView()
    private let more = NSButton()
    private var codeSize = CGSize.zero
    private var folded = false
    private var code = ""
    private var onOpen: (() -> Void)?
    /// Puts the copy button's own mark back after the check that said it copied.
    private var copiedReset: DispatchWorkItem?

    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(box)
        language.font = .systemFont(ofSize: Theme.capSize)
        language.textColor = Theme.t3
        box.addSubview(language)
        copy.isBordered = false
        copy.wantsLayer = true
        showCopied(false, animated: false)
        copy.contentTintColor = Theme.t3
        copy.target = self
        copy.action = #selector(copyCode)
        scroll.drawsBackground = false
        scroll.clipsToBounds = true
        scroll.hasHorizontalScroller = true
        scroll.hasVerticalScroller = false
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.horizontalScrollElasticity = .allowed
        scroll.verticalScrollElasticity = .none
        text.textContainer?.widthTracksTextView = false
        text.textContainer?.containerSize = CGSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        text.isHorizontallyResizable = true
        scroll.documentView = text
        scroll.wantsLayer = true
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(scrolledSideways), name: NSView.boundsDidChangeNotification,
                                               object: scroll.contentView)
        box.addSubview(scroll)
        more.isBordered = false
        more.target = self
        more.action = #selector(openAll)
        box.addSubview(more)
        box.addSubview(copy)
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(code: String, shown: NSAttributedString, size: CGSize, language: String?, hiddenLines: Int, onOpen: @escaping () -> Void) {
        if code != self.code { showCopied(false, animated: false) }
        self.code = code
        self.language.font = .systemFont(ofSize: Theme.capSize)
        self.language.stringValue = language ?? ""
        header = CodeMetrics.header(language)
        bare = language == nil
        text.textStorage?.setAttributedString(shown)
        codeSize = size
        folded = hiddenLines > 0
        self.onOpen = onOpen
        more.isHidden = !folded
        more.attributedTitle = TextStyles.plain(String(localized: "展开其余 \(hiddenLines) 行"), font: Theme.meta(), color: Theme.t3, line: Theme.metaLine)
        needsLayout = true
    }

    override func layout() {
        super.layout()
        box.frame = column
        let langHeight = max((16 * Theme.fontScale).rounded(), ceil(language.intrinsicContentSize.height))
        language.frame = CGRect(x: 16, y: floor((header - langHeight) / 2), width: column.width - 64, height: langHeight)
        let target = CodeMetrics.copyTarget
        copy.frame = CGRect(x: column.width - target, y: bare ? 0 : floor((header - target) / 2), width: target, height: target)
        let textWidth = CodeMetrics.textWidth(column.width, bare: bare)
        let visibleHeight = codeSize.height
        scroll.frame = CGRect(x: CodeMetrics.padding, y: header, width: textWidth, height: visibleHeight)
        text.frame = CGRect(x: 0, y: 0, width: max(codeSize.width + 2, textWidth), height: visibleHeight)
        more.frame = CGRect(x: 16, y: header + visibleHeight + 4, width: column.width - 32, height: Theme.metaLine + 2)
        more.alignment = .left
        updateEdges()
    }

    @objc private func scrolledSideways() { updateEdges() }


    /// Lines longer than the box fade out at its edge, and in at the other once scrolled, so a
    /// cut line never reads as the end of the code.
    private func updateEdges() {
        guard let layer = scroll.layer else { return }
        let mask = (layer.mask as? CAGradientLayer) ?? CAGradientLayer()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        guard CodeMetrics.fadeEdges(mask, width: scroll.bounds.width, codeWidth: codeSize.width, scrolled: scroll.contentView.bounds.minX) else {
            if layer.mask != nil { layer.mask = nil }
            return
        }
        mask.frame = layer.bounds
        layer.mask = mask
    }

    @objc private func copyCode() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(code, forType: .string)
        // Said where it was asked for, as other apps' copy buttons do: a check for a moment.
        showCopied(true, animated: true)
        let reset = DispatchWorkItem { [weak self] in self?.showCopied(false, animated: true) }
        copiedReset = reset
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: reset)
    }

    private func showCopied(_ copied: Bool, animated: Bool) {
        copiedReset?.cancel()
        if animated {
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.15
            copy.layer?.add(fade, forKey: "copied")
        }
        let label = copied ? String(localized: "已拷贝") : String(localized: "拷贝代码")
        copy.setAccessibilityLabel(label)
        copy.image = NSImage(systemSymbolName: copied ? StepSymbols.copied : StepSymbols.copy,
                             accessibilityDescription: label)?
            .withSymbolConfiguration(.init(pointSize: 11, weight: copied ? .semibold : .regular))
    }

    @objc private func openAll() { onOpen?() }

    override func highlight(_ query: String?, current: Int?) { text.highlight(query, current: current) }
}

/// The first click copies even if the window was behind another one.
private final class CodeCopyButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// A Markdown table, drawn directly: header in the meta size, a hairline under each row.
final class TableCell: TranscriptCell {
    private var table: TableLayout?
    /// The table, drawn in a view of its own at the column: the window getting wider or narrower
    /// only moves it. Drawn across the whole row, every table in sight was drawn again at each step
    /// of a resize, the main thread waiting on the system for each one's last picture (2026-12-04).
    private let grid = TableGrid()
    /// Its links where they are drawn, and the one pressed.
    private var links: [TextLink] = []
    private var pressed: TextLink?

    override init(frame: NSRect) {
        super.init(frame: frame)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
        addSubview(grid)
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ table: TableLayout) {
        self.table = table
        grid.table = table
        // Drawn, not laid out in views: read out a row a line, its cells in order.
        setAccessibilityValue(table.rows.map { $0.cells.map(\.string).joined(separator: String(localized: "，")) }.joined(separator: "\n"))
        grid.needsDisplay = true
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let column = column
        grid.columnWidth = column.width
        grid.frame = CGRect(origin: column.origin, size: CGSize(width: max(column.width, table?.widths.reduce(0, +) ?? 0), height: column.height))
        links = table?.links(at: column.origin) ?? []
        window?.invalidateCursorRects(for: self)
    }

    override func resetCursorRects() {
        for link in links { addCursorRect(link.frame, cursor: .pointingHand) }
    }

    /// A link in a cell opens as one in the answer's text does.
    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        pressed = links.first { $0.frame.contains(point) }
        if pressed == nil { super.mouseDown(with: event) }
    }

    override func mouseUp(with event: NSEvent) {
        defer { pressed = nil }
        let point = convert(event.locationInWindow, from: nil)
        guard let pressed, pressed.frame.contains(point) else { return super.mouseUp(with: event) }
        transcriptActions?.openLink(pressed.link)
    }
}

/// A table drawn from its top left; clicks go to the cell under it.
private final class TableGrid: NSView {
    var table: TableLayout?
    var columnWidth: CGFloat = 0 { didSet { if columnWidth != oldValue { needsDisplay = true } } }
    override var isFlipped: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    /// A row grown taller as its cells wrap anew is drawn again, or the part it grew by stays blank
    /// until it scrolls away and back.
    override func setFrameSize(_ newSize: NSSize) {
        let changed = newSize != frame.size
        super.setFrameSize(newSize)
        if changed { needsDisplay = true }
    }

    override func draw(_ dirtyRect: NSRect) {
        table?.draw(at: .zero, width: columnWidth, line: 1, scale: window?.backingScaleFactor ?? 2)
    }
}

final class RuleCell: TranscriptCell {
    private let line = FillView(fill: Theme.line, radius: 0)
    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(line)
    }
    required init?(coder: NSCoder) { fatalError() }
    override func layout() {
        super.layout()
        line.frame = CGRect(x: column.minX, y: column.midY, width: column.width, height: 1)
    }
}
