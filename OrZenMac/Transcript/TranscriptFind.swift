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
        updateMatches(keepingPlace: false)
        // From where you are reading: the first match on screen or below it.
        let top = table.rows(in: table.visibleRect).location - 1
        if !matches.isEmpty { show(match: matches.firstIndex { $0.row >= top } ?? matches.count - 1) }
    }

    func moveMatch(_ step: Int) {
        guard !matches.isEmpty else { return }
        show(match: (currentMatch + step + matches.count) % matches.count)
    }

    func updateMatches(keepingPlace: Bool) {
        let previous = matches.indices.contains(currentMatch) ? rows.indices.contains(matches[currentMatch].row) ? rows[matches[currentMatch].row].id : nil : nil
        matches = []
        if let query = findQuery {
            for (index, row) in rows.enumerated() {
                guard let text = TranscriptLayout.searchText(row.content) as NSString? else { continue }
                var search = NSRange(location: 0, length: text.length)
                var occurrence = 0
                while true {
                    let found = text.range(of: query, options: [.caseInsensitive, .widthInsensitive], range: search)
                    guard found.location != NSNotFound else { break }
                    matches.append((index, occurrence))
                    occurrence += 1
                    search = NSRange(location: NSMaxRange(found), length: text.length - NSMaxRange(found))
                }
            }
        }
        if keepingPlace, let previous, let kept = matches.firstIndex(where: { rows[$0.row].id == previous }) {
            currentMatch = kept
        } else {
            currentMatch = max(0, matches.count - 1)
        }
        let visible = table.rows(in: table.visibleRect)
        if visible.length > 0 { table.reloadData(forRowIndexes: IndexSet(integersIn: visible.location..<NSMaxRange(visible)), columnIndexes: [0]) }
        onMatches?(matches.count, currentMatch)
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
