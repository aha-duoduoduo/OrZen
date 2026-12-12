#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// A table's words as they are chosen and copied: each cell's text and its place among them all.
struct TableWords {
    let cells: [[NSAttributedString]]
    let places: TablePlaces
    let headed: Bool

    init(_ cells: [[NSAttributedString]], headed: Bool) {
        self.cells = cells
        self.headed = headed
        places = TablePlaces(lengths: cells.map { $0.map(\.length) })
    }

    init(_ layout: TableLayout) { self.init(layout.rows.map(\.cells), headed: layout.headed) }

    init(header: [[InlineRun]], rows: [[[InlineRun]]]) {
        self.init(TableLayout.cells(header: header, rows: rows), headed: !header.isEmpty)
    }

    /// All of it as one text, its cells a character apart.
    var string: String { cells.map { $0.map(\.string).joined(separator: "\t") }.joined(separator: "\n") }

    #if os(iOS)
    /// How its words are set where they only count for choosing, out of sight: far less tall than
    /// the table drawn.
    static var unseen: [NSAttributedString.Key: Any] {
        let style = NSMutableParagraphStyle()
        style.minimumLineHeight = 1
        style.maximumLineHeight = 1
        return [.font: UIFont.systemFont(ofSize: 1), .paragraphStyle: style, .foregroundColor: UIColor.clear]
    }
    #endif

    /// Words chosen in one cell, as they read: formulas as written.
    private func words(_ choice: TableChoice) -> String? {
        guard case .words(let row, let column, let range) = choice else { return nil }
        return Passage.of(cells[row][column], range: range)
    }

    private func copied(_ choice: TableChoice) -> CopiedCells? {
        guard case .cells(let rows, let columns) = choice else { return nil }
        return CopiedCells(rows: rows.map { row in
            columns.map { column in Passage.of(cells[row][column], range: NSRange(location: 0, length: cells[row][column].length)) }
        }, headed: headed && rows.lowerBound == 0)
    }

    /// As the composer quotes it, and as it reads within a passage of the text around it.
    func passage(_ choice: TableChoice) -> String { words(choice) ?? copied(choice)?.markdown ?? "" }

    /// Words copy as text; cells as a table too, for apps that take one.
    func copy(_ choice: TableChoice) {
        let cells = copied(choice)
        #if os(macOS)
        let item = NSPasteboardItem()
        item.setString(words(choice) ?? cells?.tabbed ?? "", forType: .string)
        if let cells {
            item.setString(cells.html, forType: .html)
            item.setData(cells.rtf, forType: .rtf)
        }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.writeObjects([item])
        #else
        var item: [String: Any] = ["public.utf8-plain-text": words(choice) ?? cells?.tabbed ?? ""]
        if let cells {
            item["public.html"] = cells.html
            item["public.rtf"] = cells.rtf
        }
        UIPasteboard.general.items = [item]
        #endif
    }
}

/// Where a table's words are drawn, from the table's top left.
extension TableLayout {
    /// The cell at a point, or the nearest one.
    private func cell(at point: CGPoint) -> (row: Int, column: Int)? {
        guard !rows.isEmpty, !widths.isEmpty else { return nil }
        var row = 0, y = rows[0].height
        while row < rows.count - 1, point.y >= y { row += 1; y += rows[row].height }
        var column = 0, x = widths[0]
        while column < widths.count - 1, point.x >= x - Self.gutter / 2 { column += 1; x += widths[column] }
        return (row, column)
    }

    private func box(row: Int, column: Int) -> CGRect {
        CGRect(x: widths[..<column].reduce(0, +), y: rows[..<row].reduce(0) { $0 + $1.height }, width: widths[column], height: rows[row].height)
    }

    /// Where a cell's text is drawn, as `draw` draws it.
    private func textFrame(row: Int, column: Int) -> CGRect {
        let box = box(row: row, column: column)
        return CGRect(x: box.minX, y: box.minY + Self.padding, width: box.width - Self.gutter, height: box.height)
    }

    /// The place among its words nearest a point (`TablePlaces`).
    @MainActor func index(at point: CGPoint, in words: TableWords) -> Int {
        guard let cell = cell(at: point) else { return 0 }
        let offset = TextDrawer.shared.index(at: point, in: words.cells[cell.row][cell.column], rect: textFrame(row: cell.row, column: cell.column))
        return words.places.index(row: cell.row, column: cell.column, offset: offset)
    }

    /// Where what is chosen is marked: the words, a rectangle a line; whole cells, one rectangle.
    @MainActor func marks(_ choice: TableChoice) -> [CGRect] {
        switch choice {
        case .words(let row, let column, let range):
            return TextDrawer.shared.marks(of: range, in: rows[row].cells[column], rect: textFrame(row: row, column: column))
        case .cells(let rows, let columns):
            let all = box(row: rows.lowerBound, column: columns.lowerBound).union(box(row: rows.upperBound, column: columns.upperBound))
            // To the middle of the room between two columns, so its edge is not on the next one's letters.
            let left = max(0, all.minX - Self.gutter / 2)
            return [CGRect(x: left, y: all.minY, width: all.maxX - Self.gutter / 2 - left, height: all.height)]
        }
    }

    /// The caret before the character at a place: as tall as its line, no width.
    @MainActor func caret(at index: Int, in words: TableWords) -> CGRect {
        let place = words.places.place(index)
        return TextDrawer.shared.caret(at: place.offset, in: words.cells[place.row][place.column], rect: textFrame(row: place.row, column: place.column))
    }
}
