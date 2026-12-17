import Foundation

/// Which code blocks are Mermaid diagrams to draw: those marked `mermaid` whose fence has closed.
/// Markdown takes a fence left open to the end of the text, so the last block of an answer still
/// being written is code until its closing fence comes, and only then turns into the picture.
enum DiagramBlocks {
    static func marked(_ text: String, _ blocks: [MarkdownBlock]) -> [MarkdownBlock] {
        guard blocks.contains(where: isMermaid) else { return blocks }
        let lastCode = endsInOpenFence(text) ? blocks.lastIndex { if case .code = $0 { true } else { false } } : nil
        return blocks.enumerated().map { index, block in
            guard index != lastCode, case .code(_, let code, let depth) = block, isMermaid(block) else { return block }
            return .diagram(text: code, depth: depth)
        }
    }

    private static func isMermaid(_ block: MarkdownBlock) -> Bool {
        guard case .code(let language?, _, _) = block else { return false }
        return language.lowercased() == "mermaid"
    }

    /// Whether the text ends inside a fenced code block: one opened and never closed.
    static func endsInOpenFence(_ text: String) -> Bool {
        var open: (mark: Character, count: Int)?
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let body = line.drop { $0 == " " || $0 == "\t" || $0 == ">" }
            guard let mark = body.first, mark == "`" || mark == "~" else { continue }
            let count = body.prefix { $0 == mark }.count
            guard count >= 3 else { continue }
            let rest = body.dropFirst(count)
            if let fence = open {
                if mark == fence.mark, count >= fence.count, rest.allSatisfy(\.isWhitespace) { open = nil }
            } else if mark == "~" || !rest.contains("`") {
                open = (mark, count)
            }
        }
        return open != nil
    }
}

public extension MarkdownBlock {
    /// A diagram as the code it is written in, where no picture is drawn: copied, or a document's text.
    var asCode: MarkdownBlock {
        guard case .diagram(let text, let depth) = self else { return self }
        return .code(language: "mermaid", text: text, depth: depth)
    }
}
