import Foundation
import OrZenKit

/// Words chosen in the transcript as they are copied and quoted: a list's entries as Markdown
/// writes them, paragraphs apart, a code block fenced. The text the rows draw has a list's marks
/// as a bullet or a number and a tab, its lines' own breaks as line separators.
enum Passage {
    /// `range` of a row's drawn text.
    static func of(_ text: NSAttributedString, range: NSRange) -> String {
        let string = text.string as NSString
        let words = NSMutableString(string: string.substring(with: range))
        var marks: [(range: NSRange, written: String)] = []
        text.enumerateAttribute(TextStyles.listMarkerKey, in: range) { value, mark, _ in
            guard let depth = value as? Int else { return }
            let local = NSRange(location: mark.location - range.location, length: mark.length)
            // A mark chosen only in part is left out.
            var whole = NSRange()
            _ = text.attribute(TextStyles.listMarkerKey, at: mark.location, longestEffectiveRange: &whole, in: NSRange(location: 0, length: text.length))
            guard whole == mark else { return marks.append((local, "")) }
            let marker = string.substring(with: mark).trimmingCharacters(in: .whitespacesAndNewlines)
            marks.append((local, String(repeating: "  ", count: depth) + (marker == "•" ? "-" : marker) + " "))
        }
        for mark in marks.reversed() { words.replaceCharacters(in: mark.range, with: mark.written) }
        return (words as String).replacingOccurrences(of: "\u{2028}", with: "\n").withoutRoomMark
    }

    /// A block drawn other than as text: a code block, fenced; a table, a line a row.
    static func of(_ block: MarkdownBlock) -> String? {
        func plain(_ runs: [InlineRun]) -> String { runs.map(\.text).joined() }
        switch block {
        case .code(let language, let text, _): return "```\(language ?? "")\n\(text)\n```"
        case .table(_, let header, let rows, _):
            let line = { (cells: [[InlineRun]]) in "| " + cells.map(plain).joined(separator: " | ") + " |" }
            // Markdown's tables have a header; one without gets an empty one as wide as its rows.
            let columns = max(header.count, rows.map(\.count).max() ?? 0)
            let head = header.isEmpty ? Array(repeating: [InlineRun](), count: columns) : header
            return ([line(head), "|" + String(repeating: " --- |", count: head.count)] + rows.map(line)).joined(separator: "\n")
        default: return nil
        }
    }
}
