import AppKit
import OrZenKit

/// Text chosen across the transcript's rows as one passage. A press in a row's text and a drag
/// over others chooses from the press to the pointer: the first row from where the press was, the
/// rows between whole, the last up to the pointer. The table scrolls as the drag reaches its
/// edge, and rows that scroll out and back keep their part. ⌘C copies the passage, a blank line
/// between rows. A click without a drag clears it; a double or triple click and a link are the
/// text view's own. Messages, answers, opened steps and notices take part; the lines of steps
/// and the cards do not.
@MainActor
final class TranscriptSelection {
    private struct End {
        var id: String
        var index: Int
    }

    private weak var controller: TranscriptController?
    private var anchor: End?
    private var focus: End?

    init(controller: TranscriptController) {
        self.controller = controller
    }

    /// Whether the passage runs over more than one row.
    var spansRows: Bool {
        guard let anchor, let focus else { return false }
        return anchor.id != focus.id
    }

    // MARK: Rows

    private var table: NSTableView? { controller?.table }

    /// The table's first row is a spacer; the transcript's rows follow it.
    private func tableRow(_ id: String) -> Int? { controller?.rows.firstIndex { $0.id == id }.map { $0 + 1 } }

    private func row(atTableRow index: Int) -> TranscriptRow? {
        guard let controller, index > 0, index - 1 < controller.rows.count else { return nil }
        return controller.rows[index - 1]
    }

    static func takesPart(_ row: TranscriptRow) -> Bool {
        switch row.content {
        case .block(.media): false
        case .user, .block, .notice: true
        case .detail(let detail): detail.style != .image && detail.style != .audio
        default: false
        }
    }

    /// The text of a row on screen.
    private func textView(atTableRow index: Int) -> TranscriptTextView? {
        guard let row = row(atTableRow: index), Self.takesPart(row),
              let cell = table?.view(atColumn: 0, row: index, makeIfNecessary: false) else { return nil }
        return Self.firstText(in: cell)
    }

    static func firstText(in view: NSView) -> TranscriptTextView? {
        if let text = view as? TranscriptTextView { return text }
        for sub in view.subviews {
            if let found = firstText(in: sub) { return found }
        }
        return nil
    }

    // MARK: Pressing and dragging

    /// Takes over a press in `view` and follows the drag; false leaves the press to the view.
    func track(from view: TranscriptTextView, event: NSEvent) -> Bool {
        guard let table, let window = view.window else { return false }
        let index = table.row(for: view)
        guard let row = row(atTableRow: index), Self.takesPart(row) else { return false }
        let local = view.convert(event.locationInWindow, from: nil)
        if view.hasLink(at: local) { return false }
        let start = End(id: row.id, index: view.characterIndexForInsertion(at: local))
        let extending = event.modifierFlags.contains(.shift) && anchor != nil
        if !extending { anchor = start }
        focus = start
        window.makeFirstResponder(view)
        controller?.existingQuoteChip?.hide()
        applyVisible()
        var moved = false
        while let next = window.nextEvent(matching: [.leftMouseDragged, .leftMouseUp]) {
            if next.type == .leftMouseUp { break }
            moved = true
            table.autoscroll(with: next)
            if let end = end(at: next.locationInWindow) {
                focus = end
                applyVisible()
            }
        }
        if !moved, !extending { clear() } else { controller?.offerQuote() }
        return true
    }

    /// Where the drag is: the text under the pointer, or past rows without text, the nearest
    /// text toward the press, to its end on the pointer's side.
    private func end(at point: NSPoint) -> End? {
        guard let table, let controller, let anchor, let anchorRow = tableRow(anchor.id), !controller.rows.isEmpty else { return nil }
        let local = table.convert(point, from: nil)
        let last = controller.rows.count
        var under = table.row(at: local)
        if under < 1 { under = local.y < table.rect(ofRow: 1).minY ? 1 : last }
        var candidate = under
        while candidate >= 1, candidate <= last {
            if let text = textView(atTableRow: candidate), let row = row(atTableRow: candidate) {
                if candidate == under { return End(id: row.id, index: text.characterIndexForInsertion(at: text.convert(point, from: nil))) }
                return End(id: row.id, index: under > anchorRow ? (text.string as NSString).length : 0)
            }
            if candidate == anchorRow { break }
            candidate += under > anchorRow ? -1 : 1
        }
        return nil
    }

    // MARK: Showing

    /// The part of a row chosen, its text `length` long.
    private func range(forTableRow index: Int, length: Int) -> NSRange? {
        guard let anchor, let focus, let a = tableRow(anchor.id), let f = tableRow(focus.id) else { return nil }
        let forward = (a, anchor.index) <= (f, focus.index)
        let (firstRow, firstIndex) = forward ? (a, anchor.index) : (f, focus.index)
        let (lastRow, lastIndex) = forward ? (f, focus.index) : (a, anchor.index)
        guard index >= firstRow, index <= lastRow else { return nil }
        let from = index == firstRow ? min(firstIndex, length) : 0
        let to = index == lastRow ? min(lastIndex, length) : length
        return NSRange(location: from, length: max(0, to - from))
    }

    private func show(_ text: TranscriptTextView, tableRow index: Int) {
        let range = range(forTableRow: index, length: (text.string as NSString).length) ?? NSRange(location: 0, length: 0)
        if text.selectedRange() != range { text.setSelectedRange(range) }
    }

    private func applyVisible() {
        guard let table else { return }
        let visible = table.rows(in: table.visibleRect)
        for index in visible.location..<NSMaxRange(visible) {
            if let text = textView(atTableRow: index) { show(text, tableRow: index) }
        }
    }

    /// A row's cell made again as it scrolls in: its part of the passage, if it has one.
    func apply(to cell: NSView, tableRow index: Int) {
        guard anchor != nil, let row = row(atTableRow: index), Self.takesPart(row), let text = Self.firstText(in: cell) else { return }
        show(text, tableRow: index)
    }

    func clear() {
        controller?.existingQuoteChip?.hide()
        guard anchor != nil else { return }
        anchor = nil
        focus = nil
        applyVisible()
    }

    // MARK: Copying

    /// The passage as text: each row's part, a blank line between, a list's entries as Markdown
    /// writes them (`Passage`).
    func passage() -> String? {
        guard spansRows, let controller, let anchor, let focus, let a = tableRow(anchor.id), let f = tableRow(focus.id) else { return nil }
        var parts: [String] = []
        let first = min(a, f), last = max(a, f)
        for index in first...last {
            guard let row = row(atTableRow: index), Self.takesPart(row) else { continue }
            if let text = controller.text(row)?.text {
                guard let range = range(forTableRow: index, length: text.length), range.length > 0 else { continue }
                parts.append(Passage.of(text, range: range))
            } else if case .block(let block) = row.content, index > first, index < last, let piece = Passage.of(block) {
                parts.append(piece)
            }
        }
        return parts.joined(separator: "\n\n")
    }
}
