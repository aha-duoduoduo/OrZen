import AppKit
import OrZenKit

/// The message field: Return sends, Shift-Return starts a new line, and it grows to eight lines
/// before it scrolls. Return while an input method is composing goes to the input method; what it
/// composes (pinyin letters not yet chosen) counts as text for the field's size.
final class ComposerField: NSScrollView, NSTextViewDelegate {
    /// The words as they show, and where, in the window's coordinates: what flies into the
    /// conversation as they are sent.
    func picture() -> (image: NSImage, frame: CGRect)? {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let layout = textView.layoutManager, let container = textView.textContainer else { return nil }
        let used = layout.usedRect(for: container).offsetBy(dx: textView.textContainerOrigin.x, dy: textView.textContainerOrigin.y)
        let rect = used.intersection(textView.visibleRect).integral
        guard !rect.isEmpty, let rep = textView.bitmapImageRepForCachingDisplay(in: rect) else { return nil }
        textView.cacheDisplay(in: rect, to: rep)
        let image = NSImage(size: rect.size)
        image.addRepresentation(rep)
        return (image, textView.convert(rect, to: nil))
    }

    static var line: CGFloat { (20 * Theme.fontScale).rounded() }
    static let maxLines: CGFloat = 8

    /// The text or the height changed.
    var onChange: (() -> Void)?
    var onSubmit: (() -> Void)? {
        get { textView.onSubmit }
        set { textView.onSubmit = newValue }
    }
    /// ⌘↩: sent to wait for the running turn rather than join it; on the new page, started in the background.
    var onQueue: (() -> Void)? {
        get { textView.onQueue }
        set { textView.onQueue = newValue }
    }
    /// ⇧⇥: the next permission mode, as in Claude Code.
    var onNextMode: (() -> Void)? {
        get { textView.onNextMode }
        set { textView.onNextMode = newValue }
    }
    /// Sees a key first; returns whether it took it (the command list's up, down, Return, Tab, Escape).
    var onKey: ((NSEvent) -> Bool)? {
        get { textView.onKey }
        set { textView.onKey = newValue }
    }
    /// The caret moved, by typing too.
    var onCaretMove: (() -> Void)?
    /// Pasted files or a picture; returns whether they were taken, else the paste goes in as text.
    var onPasteFiles: (([URL], NSImage?) -> Bool)? {
        get { textView.onPasteFiles }
        set { textView.onPasteFiles = newValue }
    }
    /// Files or a picture dragged over the text: true while over it, false once gone or dropped.
    var onDragFiles: ((Bool) -> Void)? {
        get { textView.onDragFiles }
        set { textView.onDragFiles = newValue }
    }
    /// Text too long for the field, pasted: true when it was taken as a tile.
    var onPasteText: ((String) -> Bool)? {
        get { textView.onPasteText }
        set { textView.onPasteText = newValue }
    }
    private(set) var height = ComposerField.line
    /// The text's own height, which past the most lines is more than `height`.
    private var textHeight = ComposerField.line
    private let textView = ComposerTextView(usingTextLayoutManager: false)

    var text: String {
        get { textView.string }
        set {
            guard newValue != textView.string else { return }
            textView.string = newValue
            markMentions()
            measure()
            textView.needsDisplay = true
        }
    }

    var placeholder: String {
        get { textView.placeholder }
        set { textView.placeholder = newValue }
    }

    var placeholderColor: NSColor {
        get { textView.placeholderColor }
        set { textView.placeholderColor = newValue }
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        drawsBackground = false
        hasVerticalScroller = false
        autohidesScrollers = true
        scrollerStyle = .overlay
        textView.delegate = self
        textView.isRichText = false
        textView.allowsUndo = true
        textView.drawsBackground = false
        textView.font = .systemFont(ofSize: Theme.readSize)
        textView.textColor = Theme.t1
        textView.insertionPointColor = Theme.t1
        textView.textContainerInset = .zero
        textView.textContainer?.lineFragmentPadding = 0
        textView.textContainer?.widthTracksTextView = true
        textView.isVerticallyResizable = true
        textView.autoresizingMask = [.width]
        applyFontScale()
        documentView = textView
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
        // Composing text changes the text without telling the delegate.
        textView.onMarkedChange = { [weak self] in
            self?.measure()
            self?.onChange?()
        }
        // AppKit brings only the caret into view, after the text changed and while an input
        // method composes, which leaves the foot of the last line in the fade.
        textView.onScrolledToCaret = { [weak self] in self?.showEnd() }
    }
    required init?(coder: NSCoder) { fatalError() }

    private func applyFontScale() {
        let font = NSFont.systemFont(ofSize: Theme.readSize)
        let line = Self.line
        let paragraph = NSMutableParagraphStyle()
        paragraph.minimumLineHeight = line
        paragraph.maximumLineHeight = line
        let lift = TextStyles.lift(font, line: line)
        textView.font = font
        textView.minSize = NSSize(width: 0, height: line)
        textView.defaultParagraphStyle = paragraph
        textView.typingAttributes = [.font: font, .foregroundColor: Theme.t1, .paragraphStyle: paragraph, .baselineOffset: lift]
        if let storage = textView.textStorage, storage.length > 0 {
            let whole = NSRange(location: 0, length: storage.length)
            storage.beginEditing()
            storage.addAttributes([.font: font, .paragraphStyle: paragraph, .baselineOffset: lift], range: whole)
            storage.endEditing()
        } else {
            textView.frame.size.height = line
        }
    }

    @objc private func fontScaleChanged() {
        applyFontScale()
        measure()
        textView.needsDisplay = true
        onChange?()
    }

    func focus() { window?.makeFirstResponder(textView) }

    /// Whether the caret, with nothing selected, is on the field's first line, or its last;
    /// wrapped lines count.
    func caretOn(firstLine: Bool) -> Bool {
        guard let layout = textView.layoutManager, layout.numberOfGlyphs > 0 else { return true }
        let caret = textView.selectedRange()
        guard caret.length == 0 else { return false }
        let last = layout.numberOfGlyphs - 1
        let line = layout.lineFragmentRect(forGlyphAt: min(layout.glyphIndexForCharacter(at: caret.location), last), effectiveRange: nil)
        // After a final line break the caret sits on a line of its own, below the last glyph's.
        if !firstLine, caret.location == textView.string.utf16.count, textView.string.hasSuffix("\n") { return true }
        return line.minY == layout.lineFragmentRect(forGlyphAt: firstLine ? 0 : last, effectiveRange: nil).minY
    }

    /// How far the text, with what an input method is composing, runs on one line.
    var oneLineWidth: CGFloat { textView.textStorage.map { ceil($0.size().width) } ?? 0 }

    /// Whether the text, with what an input method is composing, fits one line `width` wide.
    func fitsOneLine(width: CGFloat) -> Bool {
        guard let storage = textView.textStorage, storage.length > 0 else { return true }
        guard !storage.string.contains("\n") else { return false }
        return ceil(storage.size().width) <= width
    }

    func moveCaretToEnd() {
        textView.setSelectedRange(NSRange(location: textView.string.utf16.count, length: 0))
    }

    /// The word before the caret, from the last space or line break, while nothing is selected.
    var typedWord: (text: String, range: NSRange)? {
        let caret = textView.selectedRange()
        guard caret.length == 0 else { return nil }
        let string = textView.string as NSString
        var start = caret.location
        while start > 0, ![0x20, 0x0A, 0x09, 0x3000].contains(string.character(at: start - 1)) { start -= 1 }
        let range = NSRange(location: start, length: caret.location - start)
        return (string.substring(with: range), range)
    }

    /// `text` where the caret is, as if typed.
    func insertAtCaret(_ text: String) { replace(textView.selectedRange(), with: text) }

    /// The caret, or what is selected.
    var selection: NSRange { textView.selectedRange() }
    /// The left button on the text: pressed, held still a moment (whether that started
    /// something, such as voice input; if not, it goes on as a click), and let go after a hold.
    /// Set, a press waits to see which it is, and the first click in a window not in front
    /// reaches the text too.
    var onHold: ((ComposerTextView.Hold) -> Bool)? {
        get { textView.onHold }
        set { textView.onHold = newValue }
    }
    var hasFocus: Bool { window?.firstResponder === textView }

    /// `text` in place of `range` without a step to undo: words still changing as they come.
    func replaceQuietly(_ range: NSRange, with text: String) {
        let undo = textView.undoManager
        undo?.disableUndoRegistration()
        replace(range, with: text)
        undo?.enableUndoRegistration()
    }

    /// `text` in place of `range` as if typed: it can be undone, and the caret goes after it.
    func replace(_ range: NSRange, with text: String) {
        guard textView.shouldChangeText(in: range, replacementString: text) else { return }
        textView.replaceCharacters(in: range, with: text)
        textView.didChangeText()
        textView.setSelectedRange(NSRange(location: range.location + (text as NSString).length, length: 0))
    }

    override func setFrameSize(_ newSize: NSSize) {
        let rewraps = newSize.width != frame.width
        super.setFrameSize(newSize)
        if rewraps {
            textView.frame.size.width = contentSize.width
            measure()
        }
        layFade()
    }

    // Called as it scrolls and as the text's height changes.
    override func reflectScrolledClipView(_ clipView: NSClipView) {
        super.reflectScrolledClipView(clipView)
        layFade()
    }

    /// Taller than the field can show, the text scrolls and fades out at the edges it goes on past
    /// (`EdgeFade`). Shorter, it is all there: the text view itself may still be a point or two
    /// taller than the field (an empty line is taller than its text), which is no scrolling.
    private func layFade() {
        let shown = contentView.bounds
        let scrolls = textHeight > height + 0.5
        let above = scrolls && shown.minY > 0.5
        let below = scrolls && shown.maxY < textView.frame.height - 0.5
        guard above || below else {
            layer?.mask = nil
            return
        }
        wantsLayer = true
        let fade = layer?.mask as? CAGradientLayer ?? CAGradientLayer()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        EdgeFade.lay(fade, height: bounds.height, top: above ? EdgeFade.length : 0, bottom: below ? EdgeFade.length : 0, bottomUp: !isFlipped)
        fade.frame = bounds
        layer?.mask = fade
        CATransaction.commit()
    }

    func textDidChange(_ notification: Notification) {
        markMentions()
        measure()
        textView.needsDisplay = true
        onChange?()
        // Once AppKit has followed the caret and the field has its height.
        DispatchQueue.main.async { [weak self] in self?.showEnd() }
    }

    /// Typing on the last line of text taller than the field, the field shows down to the text's
    /// end: following only the caret can leave the foot of its line under the field's edge, where
    /// the fade takes it (task c0aa7e25). Composing with an input method too: AppKit scrolls to
    /// the composed words without telling the delegate (feedback 11-30, 9).
    private func showEnd() {
        guard textHeight > height + 0.5, let layout = textView.layoutManager, let container = textView.textContainer else { return }
        let length = (textView.string as NSString).length
        let caret = textView.selectedRange().upperBound
        let line: NSRect
        if caret == length, !layout.extraLineFragmentRect.isEmpty {
            line = layout.extraLineFragmentRect
        } else {
            line = layout.lineFragmentRect(forGlyphAt: layout.glyphIndexForCharacter(at: max(min(caret, length) - 1, 0)), effectiveRange: nil)
        }
        guard line.maxY >= layout.usedRect(for: container).maxY - 0.5 else { return }
        let bottom = textView.frame.height - contentView.bounds.height
        guard contentView.bounds.minY < bottom else { return }
        contentView.scroll(to: NSPoint(x: contentView.bounds.minX, y: bottom))
        reflectScrolledClipView(contentView)
    }

    /// What is mentioned with “@” gets the fill the message will show it with; the typing font
    /// stays, so the words do not jump while typed.
    private func markMentions() {
        guard let storage = textView.textStorage else { return }
        let found = Mentions.ranges(storage.string)
        let whole = NSRange(location: 0, length: storage.length)
        var marked = false
        storage.enumerateAttribute(TextStyles.codeKey, in: whole) { value, _, stop in
            if value != nil { marked = true; stop.pointee = true }
        }
        guard marked || !found.isEmpty else { return }
        storage.beginEditing()
        storage.removeAttribute(TextStyles.codeKey, range: whole)
        for range in found { storage.addAttribute(TextStyles.codeKey, value: true, range: range) }
        storage.endEditing()
        textView.typingAttributes.removeValue(forKey: TextStyles.codeKey)
    }

    func textViewDidChangeSelection(_ notification: Notification) {
        onCaretMove?()
    }

    private func measure() {
        guard let layout = textView.layoutManager, let container = textView.textContainer else { return }
        layout.ensureLayout(for: container)
        let used = max(Self.line, ceil(layout.usedRect(for: container).height))
        let next = min(used, Self.line * Self.maxLines)
        let scrolls = used > next + 0.5
        if hasVerticalScroller != scrolls { hasVerticalScroller = scrolls }
        if !scrolls, textView.frame.height > next { textView.frame.size.height = next }
        if used != textHeight {
            textHeight = used
            layFade()
        }
        guard next != height else { return }
        height = next
        layFade()
        onChange?()
    }
}

final class ComposerTextView: NSTextView {
    var onSubmit: (() -> Void)?
    /// What an input method composes changed.
    var onMarkedChange: (() -> Void)?
    /// AppKit brought the caret, or what an input method composes, into view.
    var onScrolledToCaret: (() -> Void)?
    var onQueue: (() -> Void)?
    var onNextMode: (() -> Void)?
    var onKey: ((NSEvent) -> Bool)?
    var onPasteFiles: (([URL], NSImage?) -> Bool)?
    var onPasteText: ((String) -> Bool)?
    var onDragFiles: ((Bool) -> Void)?

    // The composer lays buttons over the text's right end (the effort, fast mode): under them the
    // pointer is the arrow of a macOS button, and the text's bar only over the text itself (the
    // user, 2026-11-26). A text view sets the bar wherever the pointer enters or moves over it,
    // so the pointer is set again after it, and once more when AppKit is done with the event, as
    // the text view's own areas may come after this one.
    private var pointerArea: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let pointerArea { removeTrackingArea(pointerArea) }
        let area = NSTrackingArea(rect: .zero, options: [.cursorUpdate, .mouseEnteredAndExited, .mouseMoved, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(area)
        pointerArea = area
    }

    override func cursorUpdate(with event: NSEvent) { showPointer() }

    override func mouseEntered(with event: NSEvent) {
        super.mouseEntered(with: event)
        showPointer()
    }

    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        showPointer()
    }

    private func showPointer() {
        pointerNow()
        DispatchQueue.main.async { [weak self] in self?.pointerNow() }
    }

    private func pointerNow() {
        guard let window, !isHiddenOrHasHiddenAncestor else { return }
        let point = window.mouseLocationOutsideOfEventStream
        guard visibleRect.contains(convert(point, from: nil)) else { return }
        (covered(point) ? NSCursor.arrow : NSCursor.iBeam).set()
    }

    /// Whether what is at `point`, in the window, is laid over the text rather than the field itself.
    private func covered(_ point: NSPoint) -> Bool {
        guard let frame = window?.contentView?.superview, let hit = frame.hitTest(frame.convert(point, from: nil)) else { return false }
        return !hit.isDescendant(of: enclosingScrollView ?? self)
    }

    /// Copied files, or a picture copied without text (a screenshot), become attachments; so does
    /// text too long to write around.
    override func paste(_ sender: Any?) {
        let (urls, image) = Self.copiedFiles()
        if (!urls.isEmpty || image != nil), onPasteFiles?(urls, image) == true { return }
        if let text = NSPasteboard.general.string(forType: .string), PendingAttachment.isLong(text), onPasteText?(text) == true { return }
        super.paste(sender)
    }

    /// A plain text view turns 粘贴 off when the clipboard holds no text; files and pictures paste here too.
    override func validateUserInterfaceItem(_ item: any NSValidatedUserInterfaceItem) -> Bool {
        if item.action == #selector(paste(_:)), onPasteFiles != nil {
            let (urls, image) = Self.copiedFiles()
            if !urls.isEmpty || image != nil { return true }
        }
        return super.validateUserInterfaceItem(item)
    }

    // Files and pictures dropped on the text are added as they are pasted, not written in as
    // their paths, as a text view does; text dropped is still written in.
    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard Self.carriesFiles(sender.draggingPasteboard) else { return super.draggingEntered(sender) }
        onDragFiles?(true)
        return .copy
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        Self.carriesFiles(sender.draggingPasteboard) ? .copy : super.draggingUpdated(sender)
    }

    override func draggingExited(_ sender: NSDraggingInfo?) {
        onDragFiles?(false)
        super.draggingExited(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let board = sender.draggingPasteboard
        guard Self.carriesFiles(board) else { return super.performDragOperation(sender) }
        onDragFiles?(false)
        let (urls, image) = Self.files(on: board)
        return onPasteFiles?(urls, image) ?? false
    }

    private static func carriesFiles(_ board: NSPasteboard) -> Bool {
        board.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
            || (board.string(forType: .string) == nil && NSImage.canInit(with: board))
    }

    private static func copiedFiles() -> ([URL], NSImage?) { files(on: .general) }

    private static func files(on board: NSPasteboard) -> ([URL], NSImage?) {
        let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        let image = urls.isEmpty && board.string(forType: .string) == nil && NSImage.canInit(with: board) ? NSImage(pasteboard: board) : nil
        return (urls, image)
    }
    var placeholder = "" { didSet { if placeholder != oldValue { needsDisplay = true } } }
    var placeholderColor = Theme.t3 { didSet { needsDisplay = true } }
    /// Whether the placeholder was last drawn.
    private var showedPlaceholder = true

    /// The text view redraws only where the text changed, which would leave the rest of a longer
    /// placeholder behind: once something is written, or all of it is gone, it redraws whole.
    private func placeholderMayChange() {
        guard string.isEmpty != showedPlaceholder else { return }
        showedPlaceholder = string.isEmpty
        needsDisplay = true
    }

    override func didChangeText() {
        super.didChangeText()
        placeholderMayChange()
    }

    override func setMarkedText(_ string: Any, selectedRange: NSRange, replacementRange: NSRange) {
        super.setMarkedText(string, selectedRange: selectedRange, replacementRange: replacementRange)
        placeholderMayChange()
        onMarkedChange?()
    }

    override func unmarkText() {
        super.unmarkText()
        placeholderMayChange()
        onMarkedChange?()
    }

    override func scrollRangeToVisible(_ range: NSRange) {
        super.scrollRangeToVisible(range)
        onScrolledToCaret?()
    }

    enum Hold { case pressed, held, released }
    var onHold: ((Hold) -> Bool)?
    /// How long the button stays down, and how little it moves, to be a hold.
    private static let holdTime: TimeInterval = 0.35
    private static let holdSlack: CGFloat = 4

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { onHold != nil || super.acceptsFirstMouse(for: event) }

    /// Held down, until the button is let go: what it does then is the hold's.
    private var holding = false

    /// A press is a hold once the button stays down and still for a moment; let go or moved
    /// before, it is a click or a drag, given to the text as it came. That moment is watched for
    /// here; the hold itself goes on as events come, so nothing else waits on it.
    override func mouseDown(with event: NSEvent) {
        let modifiers = event.modifierFlags.intersection([.command, .shift, .option, .control])
        guard let onHold, let window, event.clickCount == 1, modifiers.isEmpty else { return super.mouseDown(with: event) }
        _ = onHold(.pressed)
        let deadline = Date(timeIntervalSinceNow: Self.holdTime)
        while let next = window.nextEvent(matching: [.leftMouseUp, .leftMouseDragged], until: deadline, inMode: .eventTracking, dequeue: false) {
            let moved = hypot(next.locationInWindow.x - event.locationInWindow.x, next.locationInWindow.y - event.locationInWindow.y)
            guard next.type == .leftMouseDragged, moved < Self.holdSlack else { return super.mouseDown(with: event) }
            _ = window.nextEvent(matching: .leftMouseDragged)
        }
        guard onHold(.held) else { return super.mouseDown(with: event) }
        holding = true
    }

    override func mouseDragged(with event: NSEvent) {
        if !holding { super.mouseDragged(with: event) }
    }

    override func mouseUp(with event: NSEvent) {
        guard holding else { return super.mouseUp(with: event) }
        holding = false
        _ = onHold?(.released)
    }

    override func keyDown(with event: NSEvent) {
        if !hasMarkedText(), onKey?(event) == true { return }
        let isReturn = event.keyCode == 36 || event.keyCode == 76
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if event.keyCode == 48, flags == .shift, !hasMarkedText(), let onNextMode {
            onNextMode()
            return
        }
        if isReturn, !hasMarkedText(), !event.modifierFlags.contains(.shift), !event.modifierFlags.contains(.option) {
            if event.modifierFlags.contains(.command), let onQueue { onQueue() } else { onSubmit?() }
            return
        }
        super.keyDown(with: event)
    }

    override func drawBackground(in rect: NSRect) {
        super.drawBackground(in: rect)
        if let storage = textStorage, let layout = layoutManager, let container = textContainer {
            InlineCode.fill(storage, layout: layout, container: container, origin: textContainerOrigin, in: NSRange(location: 0, length: storage.length), rect)
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        showedPlaceholder = string.isEmpty
        guard string.isEmpty, !placeholder.isEmpty else { return }
        TextStyles.plain(placeholder, font: .systemFont(ofSize: Theme.readSize), color: placeholderColor, line: ComposerField.line)
            .draw(with: CGRect(x: 0, y: 0, width: bounds.width, height: ComposerField.line), options: [.usesLineFragmentOrigin])
    }
}
