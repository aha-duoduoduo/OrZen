import AppKit
import OrZenKit

/// The messages waiting for the running turn, in rows along the top of the composer: each can
/// join the turn now or come back to the field. After a stop or a failure the queue holds; a
/// first row says so, with the sidebar's mark for it, and lets it go.
@MainActor
final class QueueTray: NSView {
    struct Entry: Equatable {
        var id: String
        var text: String
        var attachments: [AttachmentRef]
        /// On one line; a message of files alone is named by its first file.
        var shown: String {
            text.isEmpty ? attachments.first?.name ?? "" : text.split(whereSeparator: \.isNewline).joined(separator: " ")
        }
    }

    static let rowHeight: CGFloat = 30
    /// Up to five show; past that four do and one quiet line counts the rest, which move up as
    /// these go (folding a single one would save almost nothing and hide it).
    static func shown(_ count: Int) -> Int { count <= 5 ? count : 4 }
    /// The rows' glyphs sit over the add button and their text starts with the field's.
    var glyphCenter: CGFloat = 22
    var textLeft: CGFloat = 42
    /// The buttons end on the send button's edge.
    var buttonsRight: CGFloat = 8

    var onSteer: ((Entry) -> Void)?
    var onTakeBack: ((Entry) -> Void)?
    var onResume: (() -> Void)?

    private(set) var entries: [Entry] = []
    private(set) var held = false
    private var rows: [EntryRow] = []
    private let heldRow = HeldRow()
    private let resume = MenuButton()
    private let more = MoreRow()

    var height: CGFloat {
        guard !entries.isEmpty || held else { return 0 }
        let shown = Self.shown(entries.count)
        return 4 + CGFloat(shown + (held ? 1 : 0)) * Self.rowHeight + (entries.count > shown ? MoreRow.height : 0) + 4
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        resume.text = String(localized: "继续发送")
        resume.filled = true
        resume.action = { [weak self] in self?.onResume?() }
        addSubview(heldRow)
        addSubview(resume)
        addSubview(more)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    func show(_ entries: [Entry], held: Bool) {
        guard entries != self.entries || held != self.held else { return }
        self.entries = entries
        self.held = held
        let shown = Array(entries.prefix(Self.shown(entries.count)))
        while rows.count < shown.count {
            let row = EntryRow()
            row.onSteer = { [weak self, weak row] in if let entry = row?.entry { self?.onSteer?(entry) } }
            row.onTakeBack = { [weak self, weak row] in if let entry = row?.entry { self?.onTakeBack?(entry) } }
            addSubview(row)
            rows.append(row)
        }
        while rows.count > shown.count { rows.removeLast().removeFromSuperview() }
        // Stopped, the conversation takes no word mid-turn: letting the queue go sends the first.
        for (row, entry) in zip(rows, shown) { row.show(entry, steers: !held) }
        heldRow.isHidden = !held
        resume.isHidden = !held
        more.count = entries.count - shown.count
        more.isHidden = more.count <= 0
        needsLayout = true
    }

    /// The rows' words at the text size now.
    func refreshFont() {
        for row in rows { if let entry = row.entry { row.show(entry, steers: !held) } }
        heldRow.needsDisplay = true
        more.refreshFont()
        needsLayout = true
    }

    override func layout() {
        super.layout()
        var y: CGFloat = 4
        let right = bounds.width - buttonsRight
        if held {
            heldRow.frame = CGRect(x: 0, y: y, width: bounds.width, height: Self.rowHeight)
            heldRow.glyphCenter = glyphCenter
            heldRow.textLeft = textLeft
            let width = resume.fittingWidth
            resume.frame = CGRect(x: right - width, y: y + (Self.rowHeight - MenuButton.height) / 2, width: width, height: MenuButton.height)
            y += Self.rowHeight
        }
        for row in rows {
            row.glyphCenter = glyphCenter
            row.textLeft = textLeft
            row.buttonsRight = buttonsRight
            row.frame = CGRect(x: 0, y: y, width: bounds.width, height: Self.rowHeight)
            y += Self.rowHeight
        }
        if !more.isHidden {
            more.textLeft = textLeft
            more.frame = CGRect(x: 0, y: y, width: bounds.width, height: MoreRow.height)
        }
    }

    /// A line between the queue and what is being written under it.
    override func draw(_ dirtyRect: NSRect) {
        guard !entries.isEmpty || held else { return }
        Theme.line.setFill()
        let scale = window?.backingScaleFactor ?? 2
        CGRect(x: 8, y: bounds.height - 1 / scale, width: bounds.width - 16, height: 1 / scale).fill()
    }
}

/// “Paused”, with the mark the sidebar shows for a conversation whose queue holds.
private final class HeldRow: NSView {
    var glyphCenter: CGFloat = 22 { didSet { needsLayout = true } }
    var textLeft: CGFloat = 42 { didSet { needsDisplay = true } }
    private let glyph = GlyphView()
    private var label: NSAttributedString { LineText.string(String(localized: "已暂停"), font: Theme.meta(), color: Theme.t3) }

    override init(frame: NSRect) {
        super.init(frame: frame)
        glyph.glyph = .paused
        addSubview(glyph)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
        setAccessibilityLabel(String(localized: "已暂停"))
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func layout() {
        super.layout()
        glyph.frame = CGRect(x: glyphCenter - Theme.iconSize / 2, y: (bounds.height - Theme.iconSize) / 2, width: Theme.iconSize, height: Theme.iconSize)
    }

    override func draw(_ dirtyRect: NSRect) {
        LineText.draw(label, in: CGRect(x: textLeft, y: 0, width: max(0, bounds.width - textLeft - 120), height: bounds.height))
    }
}

/// One waiting message: an arrow for “next”, its text on one line, how many files go with it,
/// and what can be done with it, which comes up under the pointer: a column of the same two words
/// down every row drew the eye from the messages.
private final class EntryRow: HoverView {
    var glyphCenter: CGFloat = 22
    var textLeft: CGFloat = 42
    var buttonsRight: CGFloat = 8
    var onSteer: (() -> Void)?
    var onTakeBack: (() -> Void)?
    private(set) var entry: QueueTray.Entry?
    private let steer = MenuButton()
    private let takeBack = MenuButton()
    private var text = NSAttributedString()
    private var files = NSAttributedString()

    override init(frame: NSRect) {
        super.init(frame: frame)
        steer.text = String(localized: "插话")
        steer.toolTip = String(localized: "现在发出，加入正在进行的这一轮")
        steer.action = { [weak self] in self?.onSteer?() }
        takeBack.text = String(localized: "撤回")
        takeBack.toolTip = String(localized: "取回输入框")
        takeBack.action = { [weak self] in self?.onTakeBack?() }
        addSubview(takeBack)
        addSubview(steer)
        // Faded rather than hidden: VoiceOver still finds them.
        for button in [takeBack, steer] { button.alphaValue = 0 }
        setAccessibilityElement(true)
        setAccessibilityRole(.group)
    }

    override func hoverChanged() {
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.12
            for button in [takeBack, steer] { button.animator().alphaValue = hovering ? 1 : 0 }
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(_ entry: QueueTray.Entry, steers: Bool) {
        self.entry = entry
        // A step above its buttons, so the message reads first.
        text = LineText.string(entry.shown, font: Theme.ui(), color: Theme.t1)
        files = entry.attachments.isEmpty ? NSAttributedString()
            : LineText.string("\(entry.attachments.count)", font: Theme.meta(), color: Theme.t3)
        steer.isHidden = !steers
        setAccessibilityLabel(entry.attachments.isEmpty ? entry.shown
                              : entry.shown + String(localized: "，") + String(localized: "\(entry.attachments.count) 个附件"))
        needsLayout = true
        needsDisplay = true
    }

    override func layout() {
        super.layout()
        var right = bounds.width - buttonsRight
        let y = (bounds.height - MenuButton.height) / 2
        for button in [steer, takeBack] where !button.isHidden {
            button.frame = CGRect(x: right - button.fittingWidth, y: y, width: button.fittingWidth, height: MenuButton.height)
            right = button.frame.minX - 2
        }
    }

    private var buttonsLeft: CGFloat { [steer, takeBack].filter { !$0.isHidden }.map(\.frame.minX).min() ?? bounds.width }

    override func draw(_ dirtyRect: NSRect) {
        if let arrow = Symbol.image("arrow.turn.down.right", size: 11, color: Theme.t3) {
            Symbol.draw(arrow, centeredIn: CGRect(x: glyphCenter - 8, y: 0, width: 16, height: bounds.height))
        }
        var right = buttonsLeft - 8
        if files.length > 0, let clip = Symbol.image("paperclip", size: 11, color: Theme.t3) {
            let count = LineText.width(files)
            LineText.draw(files, width: count, in: CGRect(x: right - count, y: 0, width: count, height: bounds.height))
            right -= count + 2 + clip.size.width
            Symbol.draw(clip, centeredIn: CGRect(x: right, y: 0, width: clip.size.width, height: bounds.height))
            right -= 10
        }
        LineText.draw(text, in: CGRect(x: textLeft, y: 0, width: max(0, right - textLeft), height: bounds.height))
    }
}

/// “N more”, under the rows shown.
private final class MoreRow: NSView {
    static let height: CGFloat = 22
    var textLeft: CGFloat = 42 { didSet { needsDisplay = true } }
    var count = 0 {
        didSet {
            guard count != oldValue else { return }
            refreshFont()
            setAccessibilityLabel(label.string)
        }
    }

    func refreshFont() {
        label = LineText.string(String(localized: "还有 \(count) 条"), font: Theme.meta(), color: Theme.t3)
        needsDisplay = true
    }
    private var label = NSAttributedString()

    override init(frame: NSRect) {
        super.init(frame: frame)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        LineText.draw(label, in: CGRect(x: textLeft, y: 0, width: max(0, bounds.width - textLeft - 8), height: bounds.height))
    }
}
