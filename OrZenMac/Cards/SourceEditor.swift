import AppKit
import OrZenKit

/// The source of a text file to type in: code in its language's colors, in a fixed width.
final class SourceEditor: NSScrollView, NSTextViewDelegate, SourceEditing {
    var onChange: (() -> Void)?
    var onSave: (() -> Void)?
    private let language: String?
    private let wraps: Bool
    private let textView = SourceTextView(usingTextLayoutManager: false)
    private var coloring: Task<Void, Never>?

    var source: String {
        get { textView.string }
        set {
            textView.textStorage?.setAttributedString(SourceText.styled(newValue, language: language, wraps: wraps))
            textView.undoManager?.removeAllActions(withTarget: textView.textStorage as Any)
        }
    }

    var focusTarget: NSView { textView }
    var isComposing: Bool { textView.hasMarkedText() }

    /// Shows that far down, the caret on the first line in view, so typing starts where you look.
    func open(at fraction: CGFloat) {
        guard fraction > 0 else { return textView.setSelectedRange(NSRange(location: 0, length: 0)) }
        readFraction = fraction
        guard let layout = textView.layoutManager, let container = textView.textContainer else { return }
        let top = CGPoint(x: 0, y: contentView.bounds.minY - textView.textContainerOrigin.y + Theme.codeLine)
        let location = layout.characterIndex(for: top, in: container, fractionOfDistanceBetweenInsertionPoints: nil)
        let line = (textView.string as NSString).lineRange(for: NSRange(location: location, length: 0))
        textView.setSelectedRange(NSRange(location: line.location, length: 0))
    }

    init(text: String, language: String?, wraps: Bool) {
        self.language = language
        self.wraps = wraps
        super.init(frame: .zero)
        drawsBackground = false
        hasVerticalScroller = true
        hasHorizontalScroller = !wraps
        autohidesScrollers = true
        scrollerStyle = .overlay
        let view = textView
        view.isRichText = false
        view.importsGraphics = false
        view.usesFontPanel = false
        view.allowsUndo = true
        view.isAutomaticQuoteSubstitutionEnabled = false
        view.isAutomaticDashSubstitutionEnabled = false
        view.isAutomaticTextReplacementEnabled = false
        view.isAutomaticSpellingCorrectionEnabled = false
        view.isContinuousSpellCheckingEnabled = false
        view.drawsBackground = false
        view.insertionPointColor = Theme.t1
        view.textContainerInset = NSSize(width: 16, height: 12)
        view.textContainer?.lineFragmentPadding = 0
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = !wraps
        view.autoresizingMask = wraps ? [.width] : []
        view.textContainer?.widthTracksTextView = wraps
        if !wraps { view.textContainer?.size = CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude) }
        view.maxSize = CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        view.layoutManager?.allowsNonContiguousLayout = true
        view.textStorage?.setAttributedString(SourceText.styled(text, language: language, wraps: wraps))
        view.typingAttributes = SourceText.attributes(wraps: wraps)
        view.delegate = self
        view.onSave = { [weak self] in self?.onSave?() }
        documentView = view
    }
    required init?(coder: NSCoder) { fatalError() }

    func askKeepingMine(_ name: String, _ answer: @escaping @MainActor (Bool) -> Void) {
        guard let window else { return answer(false) }
        let alert = NSAlert()
        alert.messageText = String(localized: "文件已被改动")
        alert.informativeText = String(localized: "你编辑时，别的程序也改动了 \(name)。")
        alert.addButton(withTitle: String(localized: "保留我的内容"))
        alert.addButton(withTitle: String(localized: "载入新内容"))
        alert.beginSheetModal(for: window) { answer($0 == .alertFirstButtonReturn) }
    }

    func tell(_ message: String) {
        guard let window else { return }
        let alert = NSAlert()
        alert.messageText = String(localized: "没有保存")
        alert.informativeText = message
        alert.addButton(withTitle: String(localized: "好"))
        alert.beginSheetModal(for: window)
    }

    func textDidChange(_ notification: Notification) {
        onChange?()
        textView.typingAttributes = SourceText.attributes(wraps: wraps)
        guard language != nil else { return }
        coloring?.cancel()
        coloring = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled, let self, !self.isComposing, let storage = self.textView.textStorage else { return }
            SourceText.recolor(storage, language: self.language, wraps: self.wraps)
        }
    }
}

private final class SourceTextView: NSTextView {
    var onSave: (() -> Void)?

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command, event.charactersIgnoringModifiers == "s", window?.firstResponder === self {
            onSave?()
            return true
        }
        return super.performKeyEquivalent(with: event)
    }
}

extension NSScrollView {
    /// How far down it is read, from 0 to 1, as a position that survives another layout.
    var readFraction: CGFloat {
        get {
            layOutWholeText()
            let room = (documentView?.frame.height ?? 0) - contentView.bounds.height
            return room > 0 ? min(1, max(0, contentView.bounds.minY / room)) : 0
        }
        set {
            layOutWholeText()
            let room = (documentView?.frame.height ?? 0) - contentView.bounds.height
            guard room > 0 else { return }
            contentView.scroll(to: CGPoint(x: 0, y: room * newValue))
            reflectScrolledClipView(contentView)
        }
    }

    /// Long text lays out as far as it is read: the whole of it says how far that is.
    private func layOutWholeText() {
        guard let text = documentView as? NSTextView, let container = text.textContainer else { return }
        text.layoutManager?.ensureLayout(for: container)
    }
}
