import AppKit
import OrZenKit

@MainActor
protocol ChosenWords: NSView {
    var length: Int { get }
    var hasChosen: Bool { get }
    func place(at point: NSPoint) -> Int
    func choose(_ range: NSRange?, runsOn: Bool)
    func quotable() -> String?
    func chosenEnds() -> (first: NSRect, last: NSRect)?
}

extension NSView {
    var transcriptController: TranscriptController? {
        var view = superview
        while let current = view {
            if let table = current as? NSTableView { return table.delegate as? TranscriptController }
            view = current.superview
        }
        return nil
    }
}

/// Text chosen across the transcript's rows as one passage. A press in a row's text and a drag
/// over others chooses from the press to the pointer: the first row from where the press was, the
/// rows between whole, the last up to the pointer. The table scrolls as the drag reaches its
/// edge, and rows that scroll out and back keep their part. ⌘C copies the passage, a blank line
/// between rows. A click without a drag clears it; a double or triple click and a link are the
/// row's view's own. Messages, answers, their tables, opened steps and notices take part; the lines
/// of steps and the cards do not.
@MainActor
final class TranscriptSelection {
    private struct End {
        var id: String
        var index: Int
    }

    private weak var controller: TranscriptController?
    private var anchor: End?
    private var focus: End?
    private weak var single: (any ChosenWords)?

    init(controller: TranscriptController) {
        self.controller = controller
    }

    var spansRows: Bool {
        guard let anchor, let focus else { return false }
        return anchor.id != focus.id
    }

    var chosenRows: ClosedRange<Int>? {
        guard let controller, let a = anchor.flatMap({ controller.index(of: $0.id) }), let f = focus.flatMap({ controller.index(of: $0.id) }) else { return nil }
        return min(a, f)...max(a, f)
    }

    private var table: NSTableView? { controller?.table }

    private func tableRow(_ id: String) -> Int? { controller?.index(of: id).map { $0 + 1 } }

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

    private func words(atTableRow index: Int) -> (any ChosenWords)? {
        guard let row = row(atTableRow: index), Self.takesPart(row),
              let cell = table?.view(atColumn: 0, row: index, makeIfNecessary: false) else { return nil }
        return Self.firstWords(in: cell)
    }

    static func firstWords(in view: NSView) -> (any ChosenWords)? {
        if let words = view as? any ChosenWords { return words }
        for sub in view.subviews {
            if let found = firstWords(in: sub) { return found }
        }
        return nil
    }

    func track(from view: any ChosenWords, event: NSEvent) -> Bool {
        guard let table, let window = view.window else { return false }
        let index = table.row(for: view)
        guard let row = row(atTableRow: index), Self.takesPart(row) else { return false }
        let local = view.convert(event.locationInWindow, from: nil)
        let start = End(id: row.id, index: view.place(at: local))
        controller?.chosenCame = nil
        let extending = event.modifierFlags.contains(.shift) && anchor != nil
        if !extending {
            anchor = start
            if let last = single, last !== view { last.choose(nil, runsOn: false) }
            single = nil
        }
        focus = start
        window.makeFirstResponder(view)
        controller?.existingPassageBar?.hide()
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
        if !moved, !extending { clear() } else { controller?.offerPassageBar() }
        return true
    }

    private func end(at point: NSPoint) -> End? {
        guard let table, let controller, let anchor, let anchorRow = tableRow(anchor.id), !controller.rows.isEmpty else { return nil }
        let local = table.convert(point, from: nil)
        let last = controller.rows.count
        var under = table.row(at: local)
        if under < 1 { under = local.y < table.rect(ofRow: 1).minY ? 1 : last }
        var candidate = under
        while candidate >= 1, candidate <= last {
            if let words = words(atTableRow: candidate), let row = row(atTableRow: candidate) {
                if candidate == under { return End(id: row.id, index: words.place(at: words.convert(point, from: nil))) }
                return End(id: row.id, index: under > anchorRow ? words.length : 0)
            }
            if candidate == anchorRow { break }
            candidate += under > anchorRow ? -1 : 1
        }
        return nil
    }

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

    private func show(_ words: any ChosenWords, tableRow index: Int) {
        words.choose(range(forTableRow: index, length: words.length), runsOn: spansRows)
    }

    private func availableWords() -> [(index: Int, words: any ChosenWords)] {
        guard let table else { return [] }
        var found: [(Int, any ChosenWords)] = []
        table.enumerateAvailableRowViews { rowView, index in
            guard let row = row(atTableRow: index), Self.takesPart(row),
                  let cell = rowView.view(atColumn: 0) as? NSView, let words = Self.firstWords(in: cell) else { return }
            found.append((index, words))
        }
        return found
    }

    private func applyVisible() {
        for (index, words) in availableWords() { show(words, tableRow: index) }
    }

    func apply(to cell: NSView, tableRow index: Int) {
        guard anchor != nil, let row = row(atTableRow: index), Self.takesPart(row), let words = Self.firstWords(in: cell) else { return }
        show(words, tableRow: index)
    }

    func noteLocal(_ view: any ChosenWords) { single = view }

    func clear(except keep: (any ChosenWords)? = nil) {
        controller?.existingPassageBar?.hide()
        controller?.chosenCame = nil
        anchor = nil
        focus = nil
        if let last = single, last !== keep {
            last.choose(nil, runsOn: false)
            single = nil
        }
        for (_, words) in availableWords() where words !== keep && words.hasChosen {
            words.choose(nil, runsOn: false)
        }
    }

    func copyPassage() -> Bool {
        guard let passage = passage() else { return false }
        whole(passage) { passage in
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(passage.withoutRoomMark, forType: .string)
        }
        return true
    }

    func whole(_ passage: String, then: @escaping (String) -> Void) {
        guard let controller, spansRows, let chosen = chosenRows, chosen.contains(where: { controller.blank(controller.rows[$0]) != nil }) else { return then(passage) }
        controller.chosenCame = { [weak self] in then(self?.passage() ?? passage) }
        controller.sectionsMoved()
    }

    func passage() -> String? {
        guard spansRows, let controller, let anchor, let focus, let a = tableRow(anchor.id), let f = tableRow(focus.id) else { return nil }
        var parts: [String] = []
        let first = min(a, f), last = max(a, f)
        for index in first...last {
            guard let row = row(atTableRow: index), Self.takesPart(row) else { continue }
            if let text = controller.text(row)?.text {
                guard let range = range(forTableRow: index, length: text.length), range.length > 0 else { continue }
                parts.append(Passage.of(text, range: range))
            } else if case .block(.table(_, let header, let body, _)) = row.content {
                let words = TableWords(header: header, rows: body)
                if let range = range(forTableRow: index, length: words.places.length), let choice = words.places.choice(range, runsOn: true) {
                    parts.append(words.passage(choice))
                }
            } else if case .block(let block) = row.content, index > first, index < last, let piece = Passage.of(block) {
                parts.append(piece)
            }
        }
        return parts.joined(separator: "\n\n")
    }
}
