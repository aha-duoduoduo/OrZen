import AppKit
import OrZenKit

/// How the Mac's transcript shows what the find bar looks for (`TranscriptFind`): each place marked
/// in its row, the one shown in the middle of the view.
extension TranscriptController {
    func searching(_ query: String?) {
        if rail.suppressed != (query != nil) {
            rail.suppressed = query != nil
            placeRail()
        }
        find(query)
    }

    override func show(found index: Int) {
        guard rows.indices.contains(index) else { return }
        let row = rows[index]
        if isFolded(row) { model?.open(block: row.id) }
        pinned = false
        stopGliding()
        table.tile()
        let rect = table.rect(ofRow: index + 1)
        let y = rect.midY - (clip.bounds.height - insets.top - insets.bottom) / 2 - insets.top
        clip.scroll(to: NSPoint(x: 0, y: max(-insets.top, min(y, table.frame.height - clip.bounds.height + insets.bottom))))
        scrollView.reflectScrolledClipView(clip)
        markFound(nil)
    }

    /// Only those that show it otherwise by now: remaking every row on screen at each step of an
    /// answer arriving held the main thread (2026-12-04).
    override func markFound(_ ids: Set<String>?) {
        let visible = table.rows(in: table.visibleRect)
        guard visible.length > 0 else { return }
        let marked = IndexSet(integersIn: visible.location..<NSMaxRange(visible)).filteredIndexSet { index in
            index > 0 && index <= rows.count && ids?.contains(rows[index - 1].id) != false
        }
        if !marked.isEmpty { table.reloadData(forRowIndexes: marked, columnIndexes: [0]) }
    }
}
