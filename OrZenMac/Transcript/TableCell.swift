import AppKit
import OrZenKit

final class TableCell: TranscriptCell {
    private var table: TableLayout?
    /// The table, drawn in a view of its own at the column: the window getting wider or narrower
    /// only moves it. Drawn across the whole row, every table in sight was drawn again at each step
    /// of a resize, the main thread waiting on the system for each one's last picture (2026-12-04).
    private let grid = TableGrid()
    private var marks: TableMarks?

    override init(frame: NSRect) {
        super.init(frame: frame)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
        addSubview(grid)
        grid.onChosen = { [weak self] in self?.showMarks() }
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ table: TableLayout, answer: (() -> String?)?) {
        self.table = table
        grid.answer = answer
        let read = table.rows.map { $0.cells.map(\.string).joined(separator: String(localized: "，")) }.joined(separator: "\n")
        grid.show(table, same: read == accessibilityValue() as? String)
        setAccessibilityValue(read)
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let column = column
        grid.columnWidth = column.width
        grid.frame = CGRect(origin: column.origin, size: CGSize(width: max(column.width, table?.widths.reduce(0, +) ?? 0), height: column.height))
        marks?.frame = grid.frame
        grid.placeLinks()
    }

    private func showMarks() {
        let rects = grid.chosen.flatMap { choice in table?.marks(choice) } ?? []
        if marks == nil, !rects.isEmpty {
            let view = TableMarks(frame: grid.frame)
            addSubview(view, positioned: .below, relativeTo: grid)
            marks = view
        }
        marks?.rects = rects
    }
}

private final class TableMarks: NSView {
    var rects: [CGRect] = [] { didSet { if rects != oldValue { needsDisplay = true } } }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.selectedTextBackgroundColor.setFill()
        for rect in rects where rect.intersects(dirtyRect) { rect.fill() }
    }
}

final class TableGrid: NSView, NSMenuItemValidation {
    private var table: TableLayout?
    private var counted: TableWords?
    private var words: TableWords? {
        if counted == nil { counted = table.map(TableWords.init) }
        return counted
    }
    private(set) var chosen: TableChoice? { didSet { if chosen != oldValue { onChosen?() } } }
    var onChosen: (() -> Void)?
    var answer: (() -> String?)?
    var columnWidth: CGFloat = 0 { didSet { if columnWidth != oldValue { needsDisplay = true } } }
    private var links: [TextLink] = []
    private var pressed: (link: TextLink, event: NSEvent)?

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    func show(_ table: TableLayout, same: Bool) {
        self.table = table
        counted = nil
        if same { onChosen?() } else { chosen = nil }
        needsDisplay = true
    }

    func placeLinks() { links = table?.links(at: .zero) ?? [] }

    override func setFrameSize(_ newSize: NSSize) {
        let changed = newSize != frame.size
        super.setFrameSize(newSize)
        if changed { needsDisplay = true }
    }

    override func draw(_ dirtyRect: NSRect) {
        table?.draw(at: .zero, width: columnWidth, line: 1, scale: window?.backingScaleFactor ?? 2)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard trackingAreas.isEmpty else { return }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.cursorUpdate, .mouseMoved, .activeInKeyWindow, .inVisibleRect], owner: self))
    }

    override func cursorUpdate(with event: NSEvent) { showCursor(event) }
    override func mouseMoved(with event: NSEvent) { showCursor(event) }

    private func showCursor(_ event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        (links.contains { $0.frame.contains(point) } ? NSCursor.pointingHand : .iBeam).set()
    }

    private var selection: TranscriptSelection? { transcriptController?.selection }

    override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        pressed = nil
        if event.clickCount == 1 {
            if let link = links.first(where: { $0.frame.contains(point) }) {
                selection?.clear()
                chosen = nil
                return pressed = (link, event)
            }
            _ = selection?.track(from: self, event: event)
            return
        }
        selection?.clear()
        window?.makeFirstResponder(self)
        chosen = word(at: point, wholeCell: event.clickCount > 2)
        if chosen != nil {
            selection?.noteLocal(self)
            transcriptController?.offerPassageBar()
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard let start = pressed?.event, hypot(event.locationInWindow.x - start.locationInWindow.x, event.locationInWindow.y - start.locationInWindow.y) > 3 else { return }
        pressed = nil
        _ = selection?.track(from: self, event: start)
    }

    override func mouseUp(with event: NSEvent) {
        defer { pressed = nil }
        guard let link = pressed?.link, link.frame.contains(convert(event.locationInWindow, from: nil)) else { return }
        transcriptActions?.openLink(link.link)
    }

    private func word(at point: NSPoint, wholeCell: Bool) -> TableChoice? {
        guard let table, let words else { return nil }
        let place = words.places.place(table.index(at: point, in: words))
        let text = words.cells[place.row][place.column]
        guard text.length > 0 else { return nil }
        let range = wholeCell ? NSRange(location: 0, length: text.length) : text.doubleClick(at: min(place.offset, text.length - 1))
        return .words(row: place.row, column: place.column, range: range)
    }

    @objc func copy(_ sender: Any?) {
        if selection?.copyPassage() != true, let chosen { words?.copy(chosen) }
    }

    override func selectAll(_ sender: Any?) {
        selection?.clear()
        chosen = words?.places.everything
        if chosen != nil { selection?.noteLocal(self) }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool { item.action != #selector(copy(_:)) || chosen != nil }

    override func menu(for event: NSEvent) -> NSMenu? {
        guard let words else { return nil }
        let point = convert(event.locationInWindow, from: nil)
        if !chosenHolds(point) {
            selection?.clear()
            chosen = word(at: point, wholeCell: false)
            if chosen != nil { selection?.noteLocal(self) }
            window?.makeFirstResponder(self)
        }
        let menu = NSMenu()
        for item in passageItems(link: links.first { $0.frame.contains(point) }?.link, passage: quotable(), answer: answer?()) { menu.addItem(item) }
        if !menu.items.isEmpty { menu.addItem(.separator()) }
        if chosen != nil { menu.addItem(ActionItem(String(localized: "拷贝")) { [weak self] in self?.copy(nil) }) }
        menu.addItem(ActionItem(String(localized: "拷贝表格")) { words.places.everything.map(words.copy) })
        return menu
    }

    private func chosenHolds(_ point: NSPoint) -> Bool {
        guard let chosen, let table else { return false }
        return table.marks(chosen).contains { $0.contains(point) }
    }
}

extension TableGrid: ChosenWords {
    var length: Int { words?.places.length ?? 0 }
    var hasChosen: Bool { chosen != nil }

    func place(at point: NSPoint) -> Int {
        guard let table, let words else { return 0 }
        return table.index(at: point, in: words)
    }

    func choose(_ range: NSRange?, runsOn: Bool) {
        guard let range else { return chosen = nil }
        chosen = words?.places.choice(range, runsOn: runsOn)
    }

    func quotable() -> String? {
        let passage = selection?.passage() ?? chosen.flatMap { choice in words?.passage(choice) }
        return passage?.isEmpty == false ? passage : nil
    }

    func chosenEnds() -> (first: NSRect, last: NSRect)? {
        guard let chosen, let marks = table?.marks(chosen), let first = marks.first, let last = marks.last else { return nil }
        return (first, last)
    }
}
