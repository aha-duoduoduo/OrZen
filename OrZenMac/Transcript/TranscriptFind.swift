import AppKit
import OrZenKit

/// The find bar's search in the Mac's transcript: every place the words occur, kept up to date as
/// rows change and older history arrives, and the one shown in the middle of the view.
extension TranscriptController {
    /// `nil` when the find bar closes.
    func find(_ query: String?) {
        if rail.suppressed != (query != nil) {
            rail.suppressed = query != nil
            placeRail()
        }
        let query = query?.trimmingCharacters(in: .whitespaces)
        findQuery = query?.isEmpty == false ? query : nil
        if findQuery != nil, let host, let model {
            Task { await host.loadAllHistory(model.id) }
        }
        updateMatches()
        // From where you are reading: the first match on screen or below it.
        let top = table.rows(in: table.visibleRect).location - 1
        if !matches.isEmpty { show(match: matches.firstIndex { $0.row >= top } ?? matches.count - 1) }
    }

    func moveMatch(_ step: Int) {
        guard !matches.isEmpty else { return }
        show(match: (currentMatch + step + matches.count) % matches.count)
    }

    /// Every match again, from the find bar: the rows on screen are marked anew.
    func updateMatches() {
        _ = match(keepingPlace: false)
        let visible = table.rows(in: table.visibleRect)
        if visible.length > 0 { table.reloadData(forRowIndexes: IndexSet(integersIn: visible.location..<NSMaxRange(visible)), columnIndexes: [0]) }
        onMatches?(matches.count, currentMatch)
    }

    /// The matches in a build's rows, found before the table takes them, so every row made for
    /// the build is marked as it should be; `remark` then marks the rows the shown match left and
    /// went to. A row is searched again only when it changed: searching every row, and remaking
    /// every row on screen, at each step of an answer arriving took 30 ms of the main thread in a
    /// 500-turn conversation (2026-12-04).
    func matchAgain() -> Set<String> { match(keepingPlace: true) }

    func remark(_ moved: Set<String>) {
        let rows = markedRows(moved)
        if !rows.isEmpty { table.reloadData(forRowIndexes: rows, columnIndexes: [0]) }
        onMatches?(matches.count, currentMatch)
    }

    /// Finds every match; `keepingPlace` keeps the one shown. Returns the rows the shown match
    /// left and went to when it moved.
    private func match(keepingPlace: Bool) -> Set<String> {
        let previous = matches.indices.contains(currentMatch) && rows.indices.contains(matches[currentMatch].row)
            ? (id: rows[matches[currentMatch].row].id, occurrence: matches[currentMatch].occurrence) : nil
        let before = keepingPlace ? findCounts : [:]
        var counts: [String: (content: RowContent, count: Int)] = [:]
        matches = []
        if let query = findQuery {
            for (index, row) in rows.enumerated() {
                let count = before[row.id].flatMap { $0.content == row.content ? $0.count : nil } ?? Self.occurrences(of: query, in: row.content)
                counts[row.id] = (row.content, count)
                for occurrence in 0..<count { matches.append((index, occurrence)) }
            }
        }
        findCounts = counts
        // The same occurrence, or the first in its row once that one is gone.
        if keepingPlace, let previous, let kept = matches.firstIndex(where: { rows[$0.row].id == previous.id && $0.occurrence == previous.occurrence })
            ?? matches.firstIndex(where: { rows[$0.row].id == previous.id }) {
            currentMatch = kept
        } else {
            currentMatch = max(0, matches.count - 1)
        }
        let current = matches.indices.contains(currentMatch) ? (id: rows[matches[currentMatch].row].id, occurrence: matches[currentMatch].occurrence) : nil
        guard previous?.id != current?.id || previous?.occurrence != current?.occurrence else { return [] }
        return Set([previous?.id, current?.id].compactMap { $0 })
    }

    /// The table's rows on screen among these.
    private func markedRows(_ ids: Set<String>) -> IndexSet {
        guard !ids.isEmpty else { return [] }
        let visible = table.rows(in: table.visibleRect)
        return IndexSet(integersIn: visible.location..<NSMaxRange(visible)).filteredIndexSet { index in
            index > 0 && index <= rows.count && ids.contains(rows[index - 1].id)
        }
    }

    private static func occurrences(of query: String, in content: RowContent) -> Int {
        guard let text = TranscriptLayout.searchText(content) as NSString? else { return 0 }
        var search = NSRange(location: 0, length: text.length), count = 0
        while true {
            let found = text.range(of: query, options: [.caseInsensitive, .widthInsensitive], range: search)
            guard found.location != NSNotFound else { return count }
            count += 1
            search = NSRange(location: NSMaxRange(found), length: text.length - NSMaxRange(found))
        }
    }

    /// Scrolls to a match and marks it; a long code block it sits in opens first.
    func show(match: Int) {
        currentMatch = match
        let target = matches[match]
        let row = rows[target.row]
        if isFolded(row) { model?.open(block: row.id) }
        pinned = false
        stopGliding()
        let rect = table.rect(ofRow: target.row + 1)
        let y = rect.midY - (clip.bounds.height - insets.top - insets.bottom) / 2 - insets.top
        clip.scroll(to: NSPoint(x: 0, y: max(-insets.top, min(y, table.frame.height - clip.bounds.height + insets.bottom))))
        scrollView.reflectScrolledClipView(clip)
        let visible = table.rows(in: table.visibleRect)
        table.reloadData(forRowIndexes: IndexSet(integersIn: visible.location..<NSMaxRange(visible)), columnIndexes: [0])
        onMatches?(matches.count, currentMatch)
    }
}
