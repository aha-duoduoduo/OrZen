import Foundation

/// Files mentioned in a message as Claude Code writes them, `@path` or `@"path with spaces"`,
/// from the start of a word: set apart as code runs, the way an answer writes a path.
public enum Mentions {
    public static func runs(_ text: String) -> [InlineRun] {
        var runs: [InlineRun] = []
        var plain = ""
        var index = text.startIndex
        var wordStart = true
        while index < text.endIndex {
            let character = text[index]
            if wordStart, character == "@", let end = mentionEnd(text, after: index) {
                if !plain.isEmpty { runs.append(InlineRun(plain)); plain = "" }
                runs.append(InlineRun(String(text[index..<end]), code: true))
                index = end
                wordStart = false
                continue
            }
            plain.append(character)
            wordStart = character.isWhitespace
            index = text.index(after: index)
        }
        if !plain.isEmpty { runs.append(InlineRun(plain)) }
        return runs
    }

    /// Where the mentions are, in UTF-16 offsets as text views count.
    public static func ranges(_ text: String) -> [NSRange] {
        var offset = 0
        var found: [NSRange] = []
        for run in runs(text) {
            let length = run.text.utf16.count
            if run.code { found.append(NSRange(location: offset, length: length)) }
            offset += length
        }
        return found
    }

    /// Where a mention starting at `at` ends: after its closing quote, or at the next space.
    private static func mentionEnd(_ text: String, after at: String.Index) -> String.Index? {
        let start = text.index(after: at)
        guard start < text.endIndex, !text[start].isWhitespace else { return nil }
        if text[start] == "\"" {
            let inside = text.index(after: start)
            guard inside < text.endIndex, let close = text[inside...].firstIndex(of: "\""), close > inside else { return nil }
            return text.index(after: close)
        }
        return text[start...].firstIndex(where: \.isWhitespace) ?? text.endIndex
    }
}
