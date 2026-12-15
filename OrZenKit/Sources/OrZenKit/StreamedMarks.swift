/// Where an answer that is still being written can be shown up to: Markdown's marks tell what they
/// are only once what follows them has come, and shown before that a heading's sign or a table's
/// first line was text for a moment, the rows jumping to and fro.
public enum StreamedMarks {
    private static let marks = Set("#>*+-_=|`~:.)$0123456789 \t")

    /// `text` without a last line of nothing but marks, and without a table whose second line, which
    /// makes it one, is not whole yet.
    public static func whole(_ text: Substring) -> Substring {
        var start = text.endIndex, rows = 0, last: Substring = ""
        // The table's lines at the end, up to three: the last may be whole, with nothing after it.
        var end = text.last?.isNewline == true ? text.index(before: text.endIndex) : text.endIndex
        let ended = end != text.endIndex
        while rows < 3 {
            let begins = lineStart(text, before: end)
            let line = text[begins..<end]
            guard line.first(where: { $0 != " " && $0 != "\t" }) == "|" else { break }
            if rows == 0 { last = line }
            start = begins
            rows += 1
            guard begins > text.startIndex else { break }
            end = text.index(before: begins)
        }
        if rows == 1 || rows == 2 && !ended && last.allSatisfy(marks.contains) { return text[..<start] }
        // A further row of nothing but its first line is none yet.
        guard rows == 0 || last.allSatisfy({ " \t|".contains($0) }), !ended, !text.isEmpty else { return text }
        let begins = lineStart(text, before: text.endIndex), line = text[begins...]
        return line.allSatisfy(marks.contains) ? text[..<begins] : text
    }

    private static func lineStart(_ text: Substring, before end: Substring.Index) -> Substring.Index {
        text[..<end].lastIndex(where: \.isNewline).map { text.index(after: $0) } ?? text.startIndex
    }
}
