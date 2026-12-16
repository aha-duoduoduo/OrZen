import Foundation

/// Code in Markdown, fenced or in a line, found where CommonMark finds it: what is written there
/// stays as written by what reads the rest before CommonMark does, the formulas taken out
/// (`MathBlocks`) and the emphasis mended (`MarkdownBlocks.closingEmphasis`).
enum CodeSpans {
    struct Fence {
        var char: Character
        var count: Int
        var restIsBlank: Bool
        var nextLine: String.Index
    }

    /// Tracks whether the line being scanned lies inside a fenced code block.
    struct FenceState {
        private var open: (char: Character, count: Int)?

        /// When `start` opens, closes or lies inside a fenced code block, returns where that line ends.
        mutating func consumeLine(in s: String, from start: String.Index) -> String.Index? {
            if let line = CodeSpans.fenceLine(in: s, from: start) {
                if let current = open {
                    if line.char == current.char, line.count >= current.count, line.restIsBlank { open = nil }
                } else {
                    open = (line.char, line.count)
                }
                return line.nextLine
            }
            return open != nil ? CodeSpans.lineEnd(in: s, from: start) : nil
        }
    }

    /// The text with each stretch outside code made anew by `prose`; the code as it is.
    static func mapProse(_ text: String, _ prose: (Substring) -> String) -> String {
        var out = ""
        out.reserveCapacity(text.utf8.count)
        let end = text.endIndex
        var i = text.startIndex, from = text.startIndex
        var atLineStart = true
        var fence = FenceState()
        func code(until next: String.Index) {
            if from < i { out += prose(text[from..<i]) }
            out += text[i..<next]
            i = next
            from = next
        }
        while i < end {
            if atLineStart, let next = fence.consumeLine(in: text, from: i) {
                code(until: next)
                continue
            }
            let ch = text[i]
            if ch == "`" {
                let span = inlineCode(in: text, from: i)
                if let close = span.closeEnd { code(until: close) } else { i = span.ticksEnd }
                atLineStart = false
                continue
            }
            atLineStart = ch == "\n" || (atLineStart && (ch == " " || ch == "\t"))
            i = text.index(after: i)
        }
        if from < end { out += prose(text[from..<end]) }
        return out
    }

    /// A fenced code delimiter line at `start` (leading spaces allowed for fences inside lists).
    static func fenceLine(in s: String, from start: String.Index) -> Fence? {
        let end = s.endIndex
        var i = start
        while i < end, s[i] == " " { i = s.index(after: i) }
        guard i < end, s[i] == "`" || s[i] == "~" else { return nil }
        let ch = s[i]
        let markEnd = advance(in: s, from: i) { $0 == ch }
        let count = s.distance(from: i, to: markEnd)
        guard count >= 3 else { return nil }
        let next = lineEnd(in: s, from: markEnd)
        let rest = s[markEnd..<next].trimmingCharacters(in: .whitespacesAndNewlines)
        // Per CommonMark, backtick info strings cannot contain backticks.
        if ch == "`", rest.contains("`") { return nil }
        return Fence(char: ch, count: count, restIsBlank: rest.isEmpty, nextLine: next)
    }

    /// An inline code span starting at a backtick run at `start`: `ticksEnd` is after the opening
    /// run, and `closeEnd` is after the matching closing run when one exists before a blank line.
    static func inlineCode(in s: String, from start: String.Index) -> (ticksEnd: String.Index, closeEnd: String.Index?) {
        let ticksEnd = advance(in: s, from: start) { $0 == "`" }
        let count = s.distance(from: start, to: ticksEnd)
        var i = ticksEnd
        let end = s.endIndex
        while i < end {
            let ch = s[i]
            if ch == "\n" {
                let next = s.index(after: i)
                if next < end, s[next] == "\n" { return (ticksEnd, nil) }
                i = next
                continue
            }
            if ch == "`" {
                let runEnd = advance(in: s, from: i) { $0 == "`" }
                if s.distance(from: i, to: runEnd) == count { return (ticksEnd, runEnd) }
                i = runEnd
                continue
            }
            i = s.index(after: i)
        }
        return (ticksEnd, nil)
    }

    static func lineEnd(in s: String, from start: String.Index) -> String.Index {
        var i = start
        while i < s.endIndex {
            if s[i] == "\n" { return s.index(after: i) }
            i = s.index(after: i)
        }
        return s.endIndex
    }

    private static func advance(in s: String, from start: String.Index, while predicate: (Character) -> Bool) -> String.Index {
        var i = start
        while i < s.endIndex, predicate(s[i]) { i = s.index(after: i) }
        return i
    }
}
