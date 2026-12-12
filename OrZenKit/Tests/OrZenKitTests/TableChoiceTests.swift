#if os(macOS)
import AppKit
#endif
import Foundation
@testable import OrZenKit
import Testing

struct TableChoiceTests {
    /// What other apps read when cells are pasted: AppKit's readers of RTF and HTML, the ones
    /// TextEdit, Mail and Notes use, must find a table there, with each cell's words as they were.
    #if os(macOS)
    @Test(arguments: ["rtf", "html"]) @MainActor func pastedCellsAreATable(_ format: String) throws {
        let rows = [["名称", "a < b & c"], ["蓝色🪨 {x}\\y", "第一行\n第二行"], ["", "1,024"]]
        let copied = CopiedCells(rows: rows, headed: true)
        let read = format == "rtf" ? NSAttributedString(rtf: copied.rtf, documentAttributes: nil) : NSAttributedString(html: Data(copied.html.utf8), documentAttributes: nil)
        let text = try #require(read)
        var cells: [[Int]: String] = [:]
        text.enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: text.length)) { style, range, _ in
            guard let block = (style as? NSParagraphStyle)?.textBlocks.last as? NSTextTableBlock else { return }
            cells[[block.startingRow, block.startingColumn], default: ""] += (text.string as NSString).substring(with: range)
        }
        #expect(cells.count == 6)
        for (row, values) in rows.enumerated() {
            for (column, value) in values.enumerated() {
                let found = cells[[row, column]]?.trimmingCharacters(in: .newlines).replacingOccurrences(of: "\u{2028}", with: "\n")
                #expect(found == value)
            }
        }
    }
    #endif

    /// A cell's own line break or tab would move the cells after it into other rows and columns.
    @Test func tabbedKeepsItsShape() {
        let copied = CopiedCells(rows: [["a\nb", "c\td"], ["", "e"]], headed: false)
        #expect(copied.tabbed == "a b\tc d\n\te")
    }

    /// Dragging backwards, over empty cells and out of the table chooses the cells passed over.
    @Test func cellsBetweenTwoPlaces() {
        let places = TablePlaces(lengths: [[2, 2, 2], [1, 0, 3], [4, 1, 0]])
        for row in 0..<3 {
            for column in 0..<3 {
                let found = places.place(places.index(row: row, column: column, offset: 0))
                #expect(found.row == row && found.column == column && found.offset == 0)
            }
        }
        func between(_ a: (Int, Int, Int), _ b: (Int, Int, Int), runsOn: Bool = false) -> TableChoice? {
            let ends = [places.index(row: a.0, column: a.1, offset: a.2), places.index(row: b.0, column: b.1, offset: b.2)].sorted()
            return places.choice(NSRange(location: ends[0], length: ends[1] - ends[0]), runsOn: runsOn)
        }
        #expect(between((1, 2, 3), (1, 2, 1)) == .words(row: 1, column: 2, range: NSRange(location: 1, length: 2)))
        #expect(between((2, 0, 1), (0, 2, 1)) == .cells(rows: 0...2, columns: 0...2))
        #expect(between((0, 1, 2), (1, 1, 0)) == .cells(rows: 0...1, columns: 1...1))
        #expect(between((1, 1, 0), (1, 1, 0)) == nil)
        #expect(places.length == places.index(row: 2, column: 2, offset: 0), "selection ends at the empty last cell")
        #expect(between((0, 0, 0), (1, 1, 0), runsOn: true) == .cells(rows: 0...1, columns: 0...2))
    }
}
