#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// A table's column widths and row heights: each column as wide as its widest cell when they all
/// fit. Otherwise, on the Mac, the text column's width is shared among them (`shared`) and cells
/// wrap; on the phone the table runs past the text column and scrolls sideways, only a long cell
/// wrapping. A column is set to the side the table asks for, its header with it.
struct TableLayout: @unchecked Sendable {
    static let gutter: CGFloat = 16
    static let padding: CGFloat = 4

    var widths: [CGFloat]
    var rows: [(cells: [NSAttributedString], height: CGFloat)]
    /// Whether the first row is a header.
    var headed: Bool
    var height: CGFloat { rows.reduce(0) { $0 + $1.height } }

    /// Each cell's text as it is drawn, every row as long as the others.
    static func cells(header: [[InlineRun]], rows: [[[InlineRun]]]) -> [[NSAttributedString]] {
        let columns = max(header.count, rows.map(\.count).max() ?? 0)
        let headStyle = TextStyles.paragraph(line: Theme.metaLine)
        let cellStyle = TextStyles.paragraph(line: Theme.tableLine)
        func cell(_ runs: [InlineRun], head: Bool) -> NSAttributedString {
            head ? TextStyles.inline(runs, font: Theme.meta(.medium), color: Theme.t3, line: Theme.metaLine, paragraph: headStyle)
                 : TextStyles.inline(runs, font: Theme.ui(), color: Theme.t1, strong: Theme.t1, line: Theme.tableLine, paragraph: cellStyle)
        }
        // A table HTML writes without a header has none, not an empty first row.
        let all = (header.isEmpty ? [] : [header.map { cell($0, head: true) }]) + rows.map { $0.map { cell($0, head: false) } }
        return all.map { row in row + Array(repeating: NSAttributedString(), count: max(0, columns - row.count)) }
    }

    static func make(alignments: [TableAlignment], header: [[InlineRun]], rows: [[[InlineRun]]], width: CGFloat, measurer: TextMeasurer) -> TableLayout {
        let filled = cells(header: header, rows: rows)
        let columns = filled.first?.count ?? 0
        let unwrapped = filled.map { $0.map { measurer.size($0, width: 10_000).width } }
        let natural = (0..<columns).map { column in unwrapped.map { $0[column] }.max() ?? 0 }
        // As wide as what it holds, its lines ending a gutter past the last column.
        var widths = natural.map { $0 + gutter }
        if widths.reduce(0, +) > width {
            #if os(macOS)
            widths = shared(widths, in: width, keep: 160 * Theme.fontScale) {
                (0..<columns).map { column in
                    zip(filled, unwrapped).reduce(CGFloat(0)) { widest, row in
                        row.1[column] > widest ? max(widest, measurer.longestWord(row.0[column])) : widest
                    } + gutter
                }
            }
            #else
            // A column wraps past most of the text column's width; if that makes it all fit, the
            // room left goes back to the columns that wrap.
            let full = widths
            widths = full.map { min($0, width * 0.7) }
            let room = width - widths.reduce(0, +)
            if room > 0 {
                let cut = zip(full, widths).map { $0 - $1 }
                let total = cut.reduce(0, +)
                widths = zip(widths, cut).map { $0 + room * $1 / total }
            }
            #endif
        }
        let measured = filled.map { row -> (cells: [NSAttributedString], height: CGFloat) in
            let height = row.enumerated().map { index, text in measurer.size(text, width: widths[index] - gutter).height }.max() ?? 0
            // To their side only now: measured for its width, text set to the right is as wide as its room.
            let cells = row.enumerated().map { index, text -> NSAttributedString in
                guard index < alignments.count, alignments[index] != .leading else { return text }
                let set = NSMutableAttributedString(attributedString: text)
                set.align(alignments[index])
                return set
            }
            return (cells, max(Theme.tableLine, height) + padding * 2)
        }
        return TableLayout(widths: widths, rows: measured, headed: !header.isEmpty)
    }

    #if os(macOS)
    /// Columns that do not all fit in `room`: each keeps the width of what it holds (`full`), up to
    /// `keep`, about ten Chinese characters (the user's choice, 2026-12-12); what is left is shared
    /// by how much each still lacks. Too many columns for that, the widest give way first, each down
    /// to its longest word (`words`), and only when those do not fit either are words cut.
    private static func shared(_ full: [CGFloat], in room: CGFloat, keep: CGFloat, words: () -> [CGFloat]) -> [CGFloat] {
        let kept = full.map { min($0, keep) }
        let spare = room - kept.reduce(0, +)
        if spare >= 0 {
            let part = spare / (full.reduce(0, +) - kept.reduce(0, +))
            return zip(full, kept).map { $1 + ($0 - $1) * part }
        }
        let least = zip(kept, words()).map { min($0, $1) }
        let whole = least.reduce(0, +) <= room
        func widths(_ most: CGFloat) -> [CGFloat] {
            whole ? zip(kept, least).map { max($1, min($0, most)) } : least.map { min($0, most) }
        }
        // The most a column may have for all of them to fit, halved down to.
        var low: CGFloat = 0, high = keep
        for _ in 0..<24 {
            let most = (low + high) / 2
            if widths(most).reduce(0, +) <= room { low = most } else { high = most }
        }
        return widths(low)
    }
    #endif
}

extension TableLayout {
    /// Each row's cells from `origin`, a line `line` thick under each row but the last; `scale`,
    /// the screen's pixels to a point, for the links' lines.
    @MainActor func draw(at origin: CGPoint, width: CGFloat, line: CGFloat, scale: CGFloat) {
        var y = origin.y
        for (index, row) in rows.enumerated() {
            for (text, frame) in cells(of: row, top: y, left: origin.x) { TextDrawer.shared.draw(text, in: frame, scale: scale) }
            y += row.height
            if index < rows.count - 1 {
                Drawing.fill(CGRect(x: origin.x, y: y - 1, width: min(width, widths.reduce(0, +)), height: line), radius: 0, color: Theme.line)
            }
        }
    }

    /// Where its links are, from `origin`: what a click or a tap on one opens.
    @MainActor func links(at origin: CGPoint) -> [TextLink] {
        var y = origin.y
        var found: [TextLink] = []
        for row in rows {
            for (text, frame) in cells(of: row, top: y, left: origin.x) { found += TextDrawer.shared.links(in: text, rect: frame) }
            y += row.height
        }
        return found
    }

    private func cells(of row: (cells: [NSAttributedString], height: CGFloat), top: CGFloat, left: CGFloat) -> [(NSAttributedString, CGRect)] {
        var x = left
        return row.cells.enumerated().map { column, text in
            defer { x += widths[column] }
            return (text, CGRect(x: x, y: top + Self.padding, width: widths[column] - Self.gutter, height: row.height))
        }
    }
}
