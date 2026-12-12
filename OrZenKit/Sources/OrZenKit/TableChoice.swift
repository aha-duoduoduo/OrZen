import Foundation

/// What is chosen in a table: words within one cell, or the cells between two, whole.
public enum TableChoice: Sendable, Equatable {
    case words(row: Int, column: Int, range: NSRange)
    case cells(rows: ClosedRange<Int>, columns: ClosedRange<Int>)
}

/// A table's cells counted as one text, row after row, one character between two cells: a place in
/// it is one number, as in the texts above and below, so a choice runs over all of them alike.
public struct TablePlaces: Sendable, Equatable {
    /// Where each cell starts, and one past the last.
    private let starts: [Int]
    public let columns: Int
    public let rows: Int

    /// `lengths`: each cell's, in UTF-16 units, every row as long as the others.
    public init(lengths: [[Int]]) {
        rows = lengths.count
        columns = lengths.first?.count ?? 0
        var at = 0
        var starts = [0]
        for length in lengths.joined() {
            at += length + 1
            starts.append(at)
        }
        self.starts = starts
    }

    public var length: Int { max(0, (starts.last ?? 0) - 1) }

    public func index(row: Int, column: Int, offset: Int) -> Int { starts[row * columns + column] + offset }

    public func place(_ index: Int) -> (row: Int, column: Int, offset: Int) {
        var low = 0, high = max(0, rows * columns - 1)
        while low < high {
            let middle = (low + high + 1) / 2
            if starts[middle] <= index { low = middle } else { high = middle - 1 }
        }
        return (low / max(1, columns), low % max(1, columns), min(max(0, index - starts[low]), starts[low + 1] - starts[low] - 1))
    }

    /// What a range of it chooses: words, within one cell; the cells between its ends' two, as a
    /// rectangle; and when the choice runs on into the text above or below (`runsOn`), whole rows.
    public func choice(_ range: NSRange, runsOn: Bool) -> TableChoice? {
        guard rows > 0, columns > 0, range.length > 0 || runsOn else { return nil }
        let first = place(range.location), last = place(NSMaxRange(range))
        if runsOn { return .cells(rows: first.row...last.row, columns: 0...(columns - 1)) }
        if first.row == last.row, first.column == last.column {
            return .words(row: first.row, column: first.column, range: NSRange(location: first.offset, length: last.offset - first.offset))
        }
        return .cells(rows: first.row...last.row, columns: min(first.column, last.column)...max(first.column, last.column))
    }

    public var everything: TableChoice? {
        rows > 0 && columns > 0 ? .cells(rows: 0...(rows - 1), columns: 0...(columns - 1)) : nil
    }
}

/// Cells taken out of a table, as each app they are pasted into reads them: a text with tabs, and
/// the same as a table in HTML and RTF.
public struct CopiedCells: Sendable, Equatable {
    public var rows: [[String]]
    /// Whether the first row is the table's header.
    public var headed: Bool

    public init(rows: [[String]], headed: Bool) {
        self.rows = rows
        self.headed = headed
    }

    /// A tab between columns, a line a row. A cell's own breaks would split it: spaces there.
    public var tabbed: String {
        rows.map { $0.map { cell in String(cell.map { $0.isNewline || $0 == "\t" ? " " : $0 }) }.joined(separator: "\t") }.joined(separator: "\n")
    }

    /// As Markdown writes it. Its tables have a header; one without gets an empty one.
    public var markdown: String {
        let line = { (cells: [String]) in "| " + cells.map { $0.replacingOccurrences(of: "\n", with: "<br>") }.joined(separator: " | ") + " |" }
        let columns = rows.map(\.count).max() ?? 0
        let head = headed ? rows.first ?? [] : Array(repeating: "", count: columns)
        return ([line(head), "|" + String(repeating: " --- |", count: columns)] + rows.dropFirst(headed ? 1 : 0).map(line)).joined(separator: "\n")
    }

    public var html: String {
        func escaped(_ text: String) -> String {
            text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\n", with: "<br>")
        }
        let body = rows.enumerated().map { index, row in
            let tag = headed && index == 0 ? "th" : "td"
            return "<tr>" + row.map { "<\(tag) style=\"border:1px solid #999;padding:4px 8px;text-align:left\">\(escaped($0))</\(tag)>" }.joined() + "</tr>"
        }
        return "<meta charset=\"utf-8\"><table style=\"border-collapse:collapse\">" + body.joined() + "</table>"
    }

    /// In the subset every reader of RTF has: rows of bordered cells, anything past ASCII as \u.
    public var rtf: Data {
        func escaped(_ text: String) -> String {
            var written = ""
            for unit in text.utf16 {
                switch unit {
                case 0x0A: written += "\\line "
                case 0x09: written += "\\tab "
                case 0x5C, 0x7B, 0x7D: written += "\\" + String(UnicodeScalar(UInt8(unit)))
                case 0x20..<0x7F: written += String(UnicodeScalar(UInt8(unit)))
                default: written += "\\u\(Int16(bitPattern: unit))?"
                }
            }
            return written
        }
        let columns = rows.map(\.count).max() ?? 0
        // A page's text width, in twentieths of a point, shared by what the columns hold.
        let widest = (0..<columns).map { column in
            max(4, min(40, rows.map { column < $0.count ? $0[column].reduce(0) { $0 + ($1.isASCII ? 1 : 2) } : 0 }.max() ?? 0))
        }
        let page = min(9000, widest.reduce(0, +) * 130 + columns * 220)
        var edges: [Int] = [], filled = 0
        for width in widest {
            filled += width
            edges.append(page * filled / max(1, widest.reduce(0, +)))
        }
        let border = ["t", "l", "b", "r"].map { "\\clbrdr\($0)\\brdrs\\brdrw10" }.joined()
        let body = rows.enumerated().map { index, row in
            let bold = headed && index == 0
            return "\\trowd\\trgaph100" + edges.map { border + "\\cellx\($0)" }.joined()
                + (0..<columns).map { "\\pard\\intbl \(bold ? "\\b " : "")\(escaped($0 < row.count ? row[$0] : ""))\(bold ? "\\b0" : "")\\cell" }.joined() + "\\row\n"
        }
        return Data(("{\\rtf1\\ansi\\ansicpg1252\\uc1{\\fonttbl\\f0\\fswiss Helvetica;}\\f0\\fs24\n" + body.joined() + "\\pard}").utf8)
    }
}
