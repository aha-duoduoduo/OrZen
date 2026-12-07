import Foundation

/// A text put into Chinese a paragraph at a time, as Read Frog does a page: split where its
/// paragraphs part, code fenced off kept whole and never sent, paragraphs already in Chinese
/// kept as they are; the rest sent in batches of a few paragraphs at once, all batches together,
/// each shown as it comes back.
public enum TranslationChunks {
    public struct Chunk: Sendable, Equatable {
        public var text: String
        public var translates: Bool
    }

    /// At most this many paragraphs, and about this many characters, in one request. Read Frog
    /// sends four and 1000; measured on this service, two at a time ended twice as soon, as the
    /// slowest request holds up the rest.
    public static let batchCount = 2
    public static let batchCharacters = 600

    /// The text's paragraphs, in order, with whether each is to be put into Chinese.
    public static func split(_ text: String) -> [Chunk] {
        var chunks: [Chunk] = []
        var paragraph: [Substring] = []
        var fence: [Substring]?
        func flush() {
            let joined = paragraph.joined(separator: "\n")
            if !joined.trimmingCharacters(in: .whitespaces).isEmpty {
                chunks.append(Chunk(text: joined, translates: worthTranslating(joined)))
            }
            paragraph = []
        }
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = line.drop { $0 == " " }
            if var open = fence {
                open.append(line)
                if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                    chunks.append(Chunk(text: open.joined(separator: "\n"), translates: false))
                    fence = nil
                } else {
                    fence = open
                }
            } else if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flush()
                fence = [line]
            } else if trimmed.isEmpty {
                flush()
            } else {
                paragraph.append(line)
            }
        }
        if let open = fence { chunks.append(Chunk(text: open.joined(separator: "\n"), translates: false)) }
        flush()
        return chunks
    }

    /// The paragraphs to send, by their place in `chunks`, a few to a request.
    public static func batches(_ chunks: [Chunk]) -> [[Int]] {
        var batches: [[Int]] = []
        var current: [Int] = [], size = 0
        for (index, chunk) in chunks.enumerated() where chunk.translates {
            if !current.isEmpty, current.count == batchCount || size + chunk.text.count > batchCharacters {
                batches.append(current)
                current = []
                size = 0
            }
            current.append(index)
            size += chunk.text.count
        }
        if !current.isEmpty { batches.append(current) }
        return batches
    }

    /// The text again, each paragraph by its translation where it has one.
    public static func join(_ chunks: [Chunk], _ translated: [Int: String]) -> String {
        chunks.enumerated().map { translated[$0.offset] ?? $0.element.text }.joined(separator: "\n\n")
    }

    /// A paragraph with English words in it outside code, and not mostly Chinese.
    static func worthTranslating(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if (trimmed.hasPrefix("$$") && trimmed.hasSuffix("$$") && trimmed.count > 4)
            || (trimmed.hasPrefix("\\[") && trimmed.hasSuffix("\\]") && trimmed.count > 4) {
            return false
        }
        let prose = text.replacing(/`[^`\n]*`/, with: "")
        var latin = 0, han = 0
        for scalar in prose.unicodeScalars {
            if ("a"..."z").contains(scalar) || ("A"..."Z").contains(scalar) { latin += 1 }
            else if (0x4E00...0x9FFF).contains(scalar.value) { han += 1 }
        }
        return latin >= 4 && han * 4 < latin
    }
}
