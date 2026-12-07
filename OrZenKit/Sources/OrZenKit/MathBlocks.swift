import Foundation

/// Extracts LaTeX formulas from Markdown before CommonMark parses it, so `_`, `*`, `\\`, `\[` and
/// `\(` inside formulas are never rewritten as emphasis or escapes. Fenced code blocks and inline
/// code spans are skipped verbatim, and single-dollar pairs follow currency-safe boundaries so
/// amounts like “$5 和 $10” stay plain text.
enum MathBlocks {
    struct Span: Sendable, Equatable, Hashable {
        var latex: String
        var raw: String
        var display: Bool
    }

    struct Protected: Sendable {
        var text: String
        var spans: [Span]
    }

    static let tokenPrefix = "\u{E000}OZ"
    static let tokenSuffix = "\u{E001}"

    static func token(_ index: Int) -> String { "\(tokenPrefix)\(index)\(tokenSuffix)" }

    /// Replaces complete LaTeX formulas outside code with sentinel tokens. Unclosed delimiters
    /// (such as half-streamed formulas) are left as plain text until their closing delimiter arrives.
    static func protect(_ input: String) -> Protected {
        guard input.contains("$") || input.contains("\\(") || input.contains("\\[") else {
            return Protected(text: input, spans: [])
        }
        var out = ""
        out.reserveCapacity(input.count)
        var spans: [Span] = []
        var i = input.startIndex
        let end = input.endIndex
        var atLineStart = true
        var fenceChar: Character?
        var fenceLen = 0

        while i < end {
            // Fenced code blocks (up to 3 leading spaces + >= 3 backticks or tildes).
            if atLineStart {
                if let fence = parseFenceLine(in: input, from: i) {
                    if let open = fenceChar {
                        if fence.char == open, fence.count >= fenceLen, fence.restIsBlank {
                            fenceChar = nil
                            fenceLen = 0
                        }
                    } else {
                        fenceChar = fence.char
                        fenceLen = fence.count
                    }
                    out.append(contentsOf: input[i..<fence.nextLine])
                    i = fence.nextLine
                    atLineStart = true
                    continue
                }
                if fenceChar != nil {
                    let next = lineEnd(in: input, from: i)
                    out.append(contentsOf: input[i..<next])
                    i = next
                    atLineStart = true
                    continue
                }
            }

            let ch = input[i]

            // Newline resets line-start state.
            if ch == "\n" {
                out.append(ch)
                i = input.index(after: i)
                atLineStart = true
                continue
            }

            // Inline code span: N backticks matched by an exact run of N backticks.
            if ch == "`" {
                let tickEnd = advance(in: input, from: i, while: { $0 == "`" })
                let tickCount = input.distance(from: i, to: tickEnd)
                if let closeEnd = findInlineCodeEnd(in: input, from: tickEnd, count: tickCount) {
                    out.append(contentsOf: input[i..<closeEnd])
                    atLineStart = input[input.index(before: closeEnd)] == "\n"
                    i = closeEnd
                } else {
                    out.append(contentsOf: input[i..<tickEnd])
                    i = tickEnd
                    atLineStart = false
                }
                continue
            }

            // Backslash: handle `\\`, `\$`, `\[...\]`, `\(...\)`.
            if ch == "\\" {
                let next = input.index(after: i)
                if next < end {
                    let second = input[next]
                    if second == "\\" || second == "$" {
                        out.append(contentsOf: input[i...next])
                        i = input.index(after: next)
                        atLineStart = false
                        continue
                    }
                    if second == "[" {
                        if let match = scanBracketDisplay(in: input, openStart: i) {
                            let idx = spans.count
                            spans.append(match.span)
                            out.append(token(idx))
                            atLineStart = false
                            i = match.nextIndex
                            continue
                        }
                        out.append(contentsOf: input[i...next])
                        i = input.index(after: next)
                        atLineStart = false
                        continue
                    }
                    if second == "(" {
                        if let match = scanParenInline(in: input, openStart: i) {
                            let idx = spans.count
                            spans.append(match.span)
                            out.append(token(idx))
                            atLineStart = false
                            i = match.nextIndex
                            continue
                        }
                        out.append(contentsOf: input[i...next])
                        i = input.index(after: next)
                        atLineStart = false
                        continue
                    }
                }
                out.append(ch)
                i = next
                atLineStart = false
                continue
            }

            // Dollar delimiters: `$$...$$` or `$...$`.
            if ch == "$" {
                let next = input.index(after: i)
                if next < end, input[next] == "$" {
                    if let match = scanDollarDisplay(in: input, openStart: i) {
                        let idx = spans.count
                        spans.append(match.span)
                        out.append(token(idx))
                        atLineStart = false
                        i = match.nextIndex
                        continue
                    }
                    out.append("$$")
                    i = input.index(after: next)
                    atLineStart = false
                    continue
                }
                if let match = scanDollarInline(in: input, openStart: i) {
                    let idx = spans.count
                    spans.append(match.span)
                    out.append(token(idx))
                    atLineStart = false
                    i = match.nextIndex
                    continue
                }
                out.append(ch)
                i = next
                atLineStart = false
                continue
            }

            out.append(ch)
            i = input.index(after: i)
            if ch != " " && ch != "\t" { atLineStart = false }
        }

        return Protected(text: out, spans: spans)
    }

    /// Restores any placeholder tokens back to their raw source (for code blocks/spans).
    static func restore(_ text: String, spans: [Span]) -> String {
        guard !spans.isEmpty, text.contains(tokenPrefix) else { return text }
        var out = ""
        out.reserveCapacity(text.count)
        for piece in splitTokens(text, spans: spans) {
            switch piece {
            case .text(let s): out.append(s)
            case .span(let span): out.append(span.raw)
            }
        }
        return out
    }

    enum Piece: Sendable {
        case text(String)
        case span(Span)
    }

    /// Splits a string containing sentinel tokens into alternating plain text and math spans.
    static func splitTokens(_ text: String, spans: [Span]) -> [Piece] {
        guard !spans.isEmpty, text.contains(tokenPrefix) else {
            return text.isEmpty ? [] : [.text(text)]
        }
        var result: [Piece] = []
        var cursor = text.startIndex
        while cursor < text.endIndex {
            guard let start = text.range(of: tokenPrefix, range: cursor..<text.endIndex) else {
                result.append(.text(String(text[cursor...])))
                break
            }
            if start.lowerBound > cursor {
                result.append(.text(String(text[cursor..<start.lowerBound])))
            }
            if let close = text.range(of: tokenSuffix, range: start.upperBound..<text.endIndex),
               let index = Int(text[start.upperBound..<close.lowerBound]),
               spans.indices.contains(index) {
                result.append(.span(spans[index]))
                cursor = close.upperBound
            } else {
                result.append(.text(String(text[start.lowerBound..<start.upperBound])))
                cursor = start.upperBound
            }
        }
        return result
    }

    // MARK: - Delimiter scanners

    private struct Match {
        var span: Span
        var nextIndex: String.Index
    }

    private static func scanDollarDisplay(in s: String, openStart: String.Index) -> Match? {
        let bodyStart = s.index(openStart, offsetBy: 2)
        var i = bodyStart
        let end = s.endIndex
        var atLineStart = false
        while i < end {
            if atLineStart, parseFenceLine(in: s, from: i) != nil { return nil }
            let ch = s[i]
            if ch == "\\" {
                let next = s.index(after: i)
                i = next < end ? s.index(after: next) : next
                atLineStart = false
                continue
            }
            if ch == "$" {
                let next = s.index(after: i)
                if next < end, s[next] == "$" {
                    let closeEnd = s.index(after: next)
                    let body = cleanBlockLatex(s[bodyStart..<i])
                    guard !body.isEmpty else { return nil }
                    return Match(span: Span(latex: body, raw: String(s[openStart..<closeEnd]), display: true), nextIndex: closeEnd)
                }
            }
            atLineStart = ch == "\n"
            i = s.index(after: i)
        }
        return nil
    }

    private static func scanBracketDisplay(in s: String, openStart: String.Index) -> Match? {
        let bodyStart = s.index(openStart, offsetBy: 2)
        var i = bodyStart
        let end = s.endIndex
        var atLineStart = false
        while i < end {
            if atLineStart, parseFenceLine(in: s, from: i) != nil { return nil }
            let ch = s[i]
            if ch == "\\" {
                let next = s.index(after: i)
                if next < end, s[next] == "]" {
                    let closeEnd = s.index(after: next)
                    let body = cleanBlockLatex(s[bodyStart..<i])
                    guard !body.isEmpty else { return nil }
                    return Match(span: Span(latex: body, raw: String(s[openStart..<closeEnd]), display: true), nextIndex: closeEnd)
                }
                i = next < end ? s.index(after: next) : next
                atLineStart = false
                continue
            }
            atLineStart = ch == "\n"
            i = s.index(after: i)
        }
        return nil
    }

    private static func scanParenInline(in s: String, openStart: String.Index) -> Match? {
        let bodyStart = s.index(openStart, offsetBy: 2)
        var i = bodyStart
        let end = s.endIndex
        while i < end {
            let ch = s[i]
            if ch == "\n" {
                let next = s.index(after: i)
                if next < end, s[next] == "\n" { return nil }
                i = next
                continue
            }
            if ch == "\\" {
                let next = s.index(after: i)
                if next < end, s[next] == ")" {
                    let closeEnd = s.index(after: next)
                    let body = String(s[bodyStart..<i]).trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !body.isEmpty else { return nil }
                    return Match(span: Span(latex: body, raw: String(s[openStart..<closeEnd]), display: false), nextIndex: closeEnd)
                }
                i = next < end ? s.index(after: next) : next
                continue
            }
            i = s.index(after: i)
        }
        return nil
    }

    private static func scanDollarInline(in s: String, openStart: String.Index) -> Match? {
        // Opening `$` cannot follow an ASCII letter or digit (e.g. `US$5`, `5$`).
        if openStart > s.startIndex {
            let prev = s[s.index(before: openStart)]
            if prev.isASCII && (prev.isLetter || prev.isNumber) { return nil }
        }
        let bodyStart = s.index(after: openStart)
        let end = s.endIndex
        guard bodyStart < end else { return nil }
        let first = s[bodyStart]
        if first == " " || first == "\t" || first == "\n" || first == "\r" || first == "$" { return nil }

        var i = bodyStart
        while i < end {
            let ch = s[i]
            if ch == "\n" || ch == "\r" { return nil }
            if ch == "\\" {
                let next = s.index(after: i)
                i = next < end ? s.index(after: next) : next
                continue
            }
            if ch == "`" { return nil }
            if ch == "$" {
                let after = s.index(after: i)
                // `$$` is not a single-dollar closer.
                if after < end, s[after] == "$" { return nil }
                // Closing `$` cannot follow whitespace (`$5 和 $10`).
                let before = s[s.index(before: i)]
                if before == " " || before == "\t" { return nil }
                // Closing `$` cannot precede an ASCII digit (`$5和$10`, `$5-$10`).
                if after < end, s[after].isASCII, s[after].isNumber { return nil }
                let body = String(s[bodyStart..<i])
                guard isLikelyMath(body) else { return nil }
                return Match(span: Span(latex: body, raw: String(s[openStart..<after]), display: false), nextIndex: after)
            }
            i = s.index(after: i)
        }
        return nil
    }

    /// Distinguishes genuine single-dollar math from prose between two currency amounts
    /// (e.g. `花了 $5 和 10$` or `costs $5 and 10$`).
    private static func isLikelyMath(_ body: String) -> Bool {
        let trimmed = body.trimmingCharacters(in: .whitespaces)
        guard !trimmed.isEmpty else { return false }
        let syntax: Set<Character> = ["\\", "^", "_", "=", "<", ">", "+", "-", "*", "/", "{", "}", "|", "(", ")", "[", "]", "~", "!"]
        if trimmed.contains(where: { syntax.contains($0) }) { return true }
        let hasCJK = trimmed.unicodeScalars.contains {
            (0x2E80...0x9FFF).contains($0.value) || (0xF900...0xFAFF).contains($0.value) || (0xFF00...0xFFEF).contains($0.value)
        }
        if hasCJK { return false }
        // No LaTeX commands, operators or grouping: reject prose phrases with spaces.
        if trimmed.contains(where: { $0 == " " || $0 == "\t" }) {
            let words = trimmed.split(whereSeparator: { $0 == " " || $0 == "\t" })
            if let first = words.first, first.first?.isNumber == true,
               words.dropFirst().contains(where: { $0.count >= 2 && $0.allSatisfy({ $0.isASCII && $0.isLetter }) }) {
                return false
            }
            if words.count >= 3, words.filter({ $0.count >= 2 && $0.allSatisfy({ $0.isASCII && $0.isLetter }) }).count >= 2 {
                return false
            }
        }
        return true
    }

    private static func cleanBlockLatex(_ slice: Substring) -> String {
        let lines = slice.split(separator: "\n", omittingEmptySubsequences: false).map { line -> Substring in
            let dropped = line.drop { $0 == " " }
            if dropped.hasPrefix("> ") { return dropped.dropFirst(2) }
            if dropped.hasPrefix(">") { return dropped.dropFirst(1) }
            return line
        }
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Code block / span helpers

    private struct Fence {
        var char: Character
        var count: Int
        var restIsBlank: Bool
        var nextLine: String.Index
    }

    private static func parseFenceLine(in s: String, from start: String.Index) -> Fence? {
        let end = s.endIndex
        var i = start
        while i < end, s[i] == " " { i = s.index(after: i) }
        guard i < end, s[i] == "`" || s[i] == "~" else { return nil }
        let ch = s[i]
        let markEnd = advance(in: s, from: i, while: { $0 == ch })
        let count = s.distance(from: i, to: markEnd)
        guard count >= 3 else { return nil }
        let next = lineEnd(in: s, from: markEnd)
        let rest = s[markEnd..<next].trimmingCharacters(in: .whitespacesAndNewlines)
        // Per CommonMark, backtick info strings cannot contain backticks.
        if ch == "`", rest.contains("`") { return nil }
        return Fence(char: ch, count: count, restIsBlank: rest.isEmpty, nextLine: next)
    }

    private static func findInlineCodeEnd(in s: String, from start: String.Index, count: Int) -> String.Index? {
        var i = start
        let end = s.endIndex
        while i < end {
            let ch = s[i]
            if ch == "\n" {
                let next = s.index(after: i)
                if next < end, s[next] == "\n" { return nil }
                i = next
                continue
            }
            if ch == "`" {
                let runEnd = advance(in: s, from: i, while: { $0 == "`" })
                if s.distance(from: i, to: runEnd) == count { return runEnd }
                i = runEnd
                continue
            }
            i = s.index(after: i)
        }
        return nil
    }

    private static func lineEnd(in s: String, from start: String.Index) -> String.Index {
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
