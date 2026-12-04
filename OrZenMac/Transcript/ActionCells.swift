import AppKit
import OrZenKit

/// Under an answer: copy it whole, branch a conversation from its turn, put it into Chinese, and
/// on the right when it came. Shown while the pointer is on the answer's turn; the last answer's
/// always.
final class ActionsCell: TranscriptCell {
    /// What the turn changed, at the line's start: opens to its files.
    private let filesGlyph = GlyphView()
    private let filesLabel = NSTextField(labelWithString: "")
    private let filesChevron = ChevronView()
    private var filesWidth: CGFloat = 0
    var onFiles: (() -> Void)?
    private let copy = NSButton()
    private let branch = NSButton()
    private let translate = NSButton()
    private let time = NSTextField(labelWithString: "")
    private var actions: AnswerActions?
    private var copiedReset: DispatchWorkItem?
    /// The text scale the pictures were drawn at.
    private var drawnScale: CGFloat = 0
    var onCopy: (() -> String?)?
    var onBranch: (() -> Void)?
    var onTranslate: (() -> Void)?
    private(set) var shown = true

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        for (button, label, action) in [(copy, String(localized: "拷贝整条回答"), #selector(copyAll)),
                                        (branch, String(localized: "从这里分出新对话"), #selector(branchHere)),
                                        (translate, String(localized: "翻译"), #selector(translateIt))] {
            button.isBordered = false
            button.wantsLayer = true
            button.imagePosition = .imageOnly
            // Only its picture shows: without a title, laying it out measures no words.
            button.title = ""
            button.toolTip = label
            button.setAccessibilityLabel(label)
            button.target = self
            button.action = action
            addSubview(button)
        }
        time.alignment = .right
        addSubview(time)
        for view in [filesGlyph, filesLabel, filesChevron] as [NSView] { addSubview(view) }
    }
    required init?(coder: NSCoder) { fatalError() }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        guard let onFiles, point.x < filesChevron.frame.maxX + 4 else { return super.mouseDown(with: event) }
        onFiles()
    }

    override func resetCursorRects() {
        if onFiles != nil { addCursorRect(filesGlyph.frame.union(filesChevron.frame), cursor: .pointingHand) }
    }


    func configure(_ actions: AnswerActions) {
        let same = actions.turnId == self.actions?.turnId
        // The same pictures, size and gray as the steps' icons above them.
        if actions.itemId != self.actions?.itemId || drawnScale != Theme.fontScale {
            drawnScale = Theme.fontScale
            showCopied(false)
        }
        branch.image = StepSymbols.image(StepSymbols.branch, color: actions.branching ? Theme.t1 : Theme.t3)
        if actions.branching { Shimmer.mask(branch.layer ?? CALayer()) } else { branch.layer?.mask = nil }
        let files = actions.files
        for view in [filesGlyph, filesLabel, filesChevron] as [NSView] { view.isHidden = files == nil }
        if let files {
            filesGlyph.glyph = RowText.glyph(files)
            filesLabel.attributedStringValue = RowText.summary(files)
            filesWidth = ceil(filesLabel.attributedStringValue.size().width)
            filesChevron.setOpen(files.opened, animated: same)
        }
        window?.invalidateCursorRects(for: self)
        self.actions = actions
        translate.isHidden = !actions.translatable
        translate.image = StepSymbols.translate(color: actions.translated || actions.translating ? Theme.t1 : Theme.t3)
        translate.toolTip = actions.translated ? String(localized: "看原文") : String(localized: "翻译")
        if actions.translating { Shimmer.mask(translate.layer ?? CALayer()) } else { translate.layer?.mask = nil }
        // Read, so in the quiet text's gray (not the marks'), and set as the files' count is, on its baseline.
        time.attributedStringValue = RowText.line(TimeText.stamp(actions.time), Theme.t3,
                                                  font: .monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular))
        needsLayout = true
    }

    /// In sight or out of it, as the pointer comes onto the answer or leaves.
    func show(_ value: Bool, animated: Bool) {
        guard value != shown else { return }
        shown = value
        let alpha: CGFloat = value ? 1 : 0
        if animated {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.15
                for view in [copy, branch, translate, time] { view.animator().alphaValue = alpha }
            }
        } else {
            for view in [copy, branch, translate, time] { view.alphaValue = alpha }
        }
    }

    override func layout() {
        super.layout()
        // The first icon lines up with the answer's text.
        // What the turn changed on the left, as a step's line; at the right the actions, the time last.
        let line = Theme.metaLine
        let top = column.minY + (column.height - line) / 2
        filesGlyph.frame = CGRect(x: column.minX, y: top + (line - Theme.stepIcon) / 2, width: Theme.stepIcon, height: Theme.stepIcon)
        filesLabel.frame = CGRect(x: column.minX + Theme.stepIcon + 8 - 2, y: top, width: filesWidth + 4, height: line)
        filesChevron.frame = CGRect(x: filesLabel.frame.maxX + 4, y: top + (line - ChevronView.size) / 2, width: ChevronView.size, height: ChevronView.size)
        let timeWidth = ceil(time.attributedStringValue.size().width) + 4
        // Its last digit on the column's edge: a label keeps 2 points beside its text.
        time.frame = CGRect(x: column.maxX + 2 - timeWidth, y: top, width: timeWidth, height: line)
        let size = max(24, Theme.metaLine + 6)
        var x = time.frame.minX - 10
        let y = column.minY + (column.height - size) / 2
        for button in [translate, branch, copy] where !button.isHidden {
            x -= size
            button.frame = CGRect(x: x, y: y, width: size, height: size)
            x -= 4
        }
    }

    @objc private func copyAll() {
        guard let text = onCopy?(), !text.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        showCopied(true)
        let reset = DispatchWorkItem { [weak self] in self?.showCopied(false) }
        copiedReset = reset
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: reset)
    }

    private func showCopied(_ copied: Bool) {
        copiedReset?.cancel()
        let fade = CATransition()
        fade.type = .fade
        fade.duration = 0.15
        copy.layer?.add(fade, forKey: "copied")
        copy.image = StepSymbols.image(copied ? StepSymbols.copied : StepSymbols.copy, color: copied ? Theme.t1 : Theme.t3)
        copy.setAccessibilityLabel(copied ? String(localized: "已拷贝") : String(localized: "拷贝整条回答"))
    }

    @objc private func branchHere() { onBranch?() }
    @objc private func translateIt() { onTranslate?() }
}

/// Where a branched conversation left the one it came from: a quiet line across the column with
/// a word in its middle; clicked, the conversation it came from opens.
final class ForkCell: TranscriptCell {
    private let label = NSTextField(labelWithString: "")
    private let left = FillView(fill: Theme.line, radius: 0)
    private let right = FillView(fill: Theme.line, radius: 0)
    var onOpen: (() -> Void)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        let text = NSMutableAttributedString(attributedString: StepSymbols.inline(.message, color: Theme.t3))
        text.append(RowText.line(" " + String(localized: "从这里分出"), Theme.t3))
        label.attributedStringValue = text
        for view in [left, right, label] { addSubview(view) }
        setAccessibilityElement(true)
        setAccessibilityRole(.button)
        setAccessibilityLabel(String(localized: "从这里分出，打开原来的对话"))
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        let width = ceil(label.attributedStringValue.size().width) + 4
        let middle = column.midX
        label.frame = CGRect(x: middle - width / 2, y: column.minY, width: width, height: Theme.metaLine)
        let y = column.minY + Theme.metaLine / 2
        left.frame = CGRect(x: column.minX, y: y, width: max(0, middle - width / 2 - 10 - column.minX), height: 1)
        right.frame = CGRect(x: middle + width / 2 + 10, y: y, width: max(0, column.maxX - middle - width / 2 - 10), height: 1)
    }

    override func resetCursorRects() { addCursorRect(label.frame, cursor: .pointingHand) }
    override func mouseDown(with event: NSEvent) {
        guard label.frame.contains(convert(event.locationInWindow, from: nil)) else { return super.mouseDown(with: event) }
        onOpen?()
    }
    override func accessibilityPerformPress() -> Bool {
        onOpen?()
        return true
    }
}
