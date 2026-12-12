import Foundation
import Markdown

/// A piece of inline text with its style.
public struct InlineRun: Sendable, Equatable, Hashable {
    public var text: String
    public var bold = false
    public var italic = false
    public var code = false
    public var strike = false
    public var link: String?
    /// A picture in the line, in a document only; `text` is the mark it stands as.
    public var image: InlineImage?
    /// A LaTeX formula in the line; `text` keeps the raw formula with delimiters for copy, search and fallback.
    public var math: String?

    public init(_ text: String, bold: Bool = false, italic: Bool = false, code: Bool = false, strike: Bool = false, link: String? = nil, image: InlineImage? = nil, math: String? = nil) {
        self.text = text; self.bold = bold; self.italic = italic; self.code = code; self.strike = strike; self.link = link; self.image = image; self.math = math
    }
}

public struct ListEntry: Sendable, Equatable, Hashable {
    /// Empty for an item's text going on after a code block or table it holds.
    public var marker: String
    public var depth: Int
    /// The item's paragraphs: later ones line up with the first one's text, not its marker.
    public var paragraphs: [[InlineRun]]
}

public enum TableAlignment: Sendable, Equatable, Hashable { case leading, center, trailing }

extension MarkdownBlocks {
    /// Bold or italic that ends with a mark and runs straight on, as Chinese writes it
    /// (`**原因：**顶栏…`): CommonMark does not take marks between a punctuation mark and a letter as
    /// closing, so the stars showed. The punctuation moves out after them (`**原因**：顶栏`), which
    /// reads the same. Code, fenced or in a line, is left as it is.
    static func closingEmphasis(_ text: String) -> String {
        guard text.contains("**") || text.contains("__") else { return text }
        // The marks that opened the code block it is in: only as many of the same, alone, close it.
        var fence: Substring?
        return text.split(separator: "\n", omittingEmptySubsequences: false).map { line -> String in
            let trimmed = line.drop { $0 == " " }
            if let mark = trimmed.first, mark == "`" || mark == "~" {
                let marks = trimmed.prefix { $0 == mark }
                if marks.count >= 3 {
                    if let open = fence {
                        if open.first == mark, marks.count >= open.count, trimmed.dropFirst(marks.count).allSatisfy(\.isWhitespace) { fence = nil }
                    } else {
                        fence = marks
                    }
                    return String(line)
                }
            }
            guard fence == nil, line.contains("**") || line.contains("__") else { return String(line) }
            // Between code spans only: even pieces are prose, odd ones code.
            return line.split(separator: "`", omittingEmptySubsequences: false).enumerated().map { index, piece in
                index % 2 == 1 ? String(piece) : String(piece).replacing(
                    /(\*\*|__)([^\s*_](?:[^*_\n]*?[^\s*_])?)(\p{P}+)\1(?=[^\s\p{P}])/) { match in
                        match.output.1 + match.output.2 + match.output.1 + match.output.3
                    }
            }.joined(separator: "`")
        }.joined(separator: "\n")
    }
}

/// One top-level block of a Markdown answer; the transcript gives each its own row.
public enum MarkdownBlock: Sendable, Equatable, Hashable {
    case paragraph([InlineRun])
    case heading(level: Int, [InlineRun])
    case list([ListEntry])
    case quote([InlineRun])
    /// `depth`: how many list levels it is set in, as an item's own code block or table is.
    case code(language: String?, text: String, depth: Int = 0)
    case table(alignments: [TableAlignment], header: [[InlineRun]], rows: [[[InlineRun]]], depth: Int = 0)
    /// A standalone LaTeX display formula (`$$...$$` or `\[...\]`); `raw` keeps the original text.
    case math(latex: String, raw: String, depth: Int = 0)
    /// Files shown on their own, by a paragraph that is only images, or only names them. Several
    /// are all pictures, shown side by side; any other kind has a row of its own.
    case media([MediaRef])
    case rule
}

public enum MarkdownBlocks {
    public static func parse(_ text: String) -> [MarkdownBlock] {
        let protected = MathBlocks.protect(text)
        let spans = protected.spans
        let document = Document(parsing: closingEmphasis(protected.text), options: [.disableSmartOpts])
        return shownTogether(document.children.flatMap { child -> [MarkdownBlock] in
            if let list = child as? ListItemContainer { return mediaList(list, spans: spans) ?? listBlocks(list, spans: spans) }
            if let paragraph = child as? Paragraph {
                if let refs = media(paragraph, spans: spans) { return refs.map { .media([$0]) } }
                if let parts = separated(paragraph, spans: spans) { return parts }
                return paragraphBlocks(paragraph, depth: 0, rich: false, spans: spans)
            }
            return block(child, spans: spans).map { [$0] } ?? []
        })
    }

    /// Pictures one after another show side by side.
    private static func shownTogether(_ blocks: [MarkdownBlock]) -> [MarkdownBlock] {
        var result: [MarkdownBlock] = []
        for block in blocks {
            if case .media(let refs) = block, refs.allSatisfy({ $0.kind == .image }),
               case .media(let earlier)? = result.last, earlier.allSatisfy({ $0.kind == .image }) {
                result[result.count - 1] = .media(earlier + refs)
            } else {
                result.append(block)
            }
        }
        return result
    }

    /// `rich`: read for a document, its pictures and HTML kept in the lines (`inline`).
    static func block(_ markup: Markup, rich: Bool = false, spans: [MathBlocks.Span] = []) -> MarkdownBlock? {
        switch markup {
        case let paragraph as Paragraph:
            let runs = inline(paragraph, rich: rich, spans: spans)
            return runs.isEmpty ? nil : .paragraph(runs)
        case let heading as Heading:
            return .heading(level: heading.level, inline(heading, rich: rich, spans: spans))
        case let quote as BlockQuote:
            return .quote(joined(quote.children.map { child in
                child is Paragraph ? inline(child, rich: rich, spans: spans) : [InlineRun(MathBlocks.restore(child.format(), spans: spans))]
            }))
        case let code as CodeBlock:
            return self.code(code, depth: 0, spans: spans)
        case let table as Table:
            return self.table(table, depth: 0, rich: rich, spans: spans)
        case is ThematicBreak:
            return .rule
        case let html as HTMLBlock:
            let raw = breaking(MathBlocks.restore(html.rawHTML, spans: spans)).trimmingCharacters(in: .whitespacesAndNewlines)
            return raw.isEmpty ? nil : .paragraph([InlineRun(raw)])
        default:
            let raw = MathBlocks.restore(markup.format(), spans: spans).trimmingCharacters(in: .whitespacesAndNewlines)
            return raw.isEmpty ? nil : .paragraph([InlineRun(raw)])
        }
    }

    /// HTML that shows as written but for its line breaks: a line that is only `<br>` starts a block of it.
    private static func breaking(_ html: String) -> String { html.replacing(/<br\s*\/?>[ \t]*\n?/.ignoresCase(), with: "\n") }

    private static func isBreak(_ markup: Markup) -> Bool { (markup as? InlineHTML).flatMap { HTMLTag($0.rawHTML[...]) }?.name == "br" }

    static func paragraphBlocks(_ paragraph: Paragraph, depth: Int = 0, rich: Bool = false, spans: [MathBlocks.Span] = []) -> [MarkdownBlock] {
        guard !spans.isEmpty else {
            let runs = inline(paragraph, rich: rich)
            return runs.isEmpty ? [] : [.paragraph(runs)]
        }
        let parts = inlineParts(paragraph, rich: rich, spans: spans)
        guard parts.contains(where: { if case .displayMath = $0 { true } else { false } }) else {
            let runs = parts.map { part -> InlineRun in
                switch part {
                case .run(let run): run
                case .displayMath(let latex, let raw): InlineRun(raw, math: latex)
                }
            }
            return runs.isEmpty ? [] : [.paragraph(runs)]
        }
        var blocks: [MarkdownBlock] = []
        var current: [InlineRun] = []
        func flush() {
            while let first = current.first, first.math == nil, first.image == nil, !first.code {
                let trimmed = String(first.text.drop { $0 == " " || $0 == "\n" || $0 == "\t" })
                if trimmed.isEmpty { current.removeFirst() } else { current[0].text = trimmed; break }
            }
            while let last = current.last, last.math == nil, last.image == nil, !last.code {
                let trimmed = String(last.text.reversed().drop { $0 == " " || $0 == "\n" || $0 == "\t" }.reversed())
                if trimmed.isEmpty { current.removeLast() } else { current[current.count - 1].text = trimmed; break }
            }
            if !current.isEmpty { blocks.append(.paragraph(current)) }
            current = []
        }
        for part in parts {
            switch part {
            case .run(let run):
                current.append(run)
            case .displayMath(let latex, let raw):
                flush()
                blocks.append(.math(latex: latex, raw: raw, depth: depth))
            }
        }
        flush()
        return blocks
    }

    private static func code(_ code: CodeBlock, depth: Int, spans: [MathBlocks.Span] = []) -> MarkdownBlock {
        var text = MathBlocks.restore(code.code, spans: spans)
        if text.hasSuffix("\n") { text.removeLast() }
        return .code(language: code.language.flatMap { $0.isEmpty ? nil : $0 }, text: text, depth: depth)
    }

    private static func table(_ table: Table, depth: Int, rich: Bool = false, spans: [MathBlocks.Span] = []) -> MarkdownBlock {
        let alignments = table.columnAlignments.map { alignment -> TableAlignment in
            switch alignment { case .center: .center; case .right: .trailing; default: .leading }
        }
        let header: [[InlineRun]] = table.head.cells.map { inline($0, rich: rich, spans: spans) }
        let rows: [[[InlineRun]]] = table.body.rows.map { row in row.cells.map { inline($0, rich: rich, spans: spans) } }
        return .table(alignments: alignments, header: header, rows: rows, depth: depth)
    }

    /// A list as blocks: its entries in order, nested lists after their item's text, broken where
    /// an item holds a code block or a table, which show as blocks of their own set in to the
    /// item's text; what follows goes on as the list, the item's later text without a marker.
    static func listBlocks(_ list: ListItemContainer, rich: Bool = false, spans: [MathBlocks.Span] = []) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var entries: [ListEntry] = []
        func walk(_ list: ListItemContainer, depth: Int) {
            let ordered = list as? OrderedList
            for (index, item) in list.listItems.enumerated() {
                var marker = ordered.map { "\(Int($0.startIndex) + index)." } ?? "•"
                if let checkbox = item.checkbox { marker = checkbox == .checked ? "☑" : "☐" }
                var paragraphs: [[InlineRun]] = []
                var marked = false
                // The item's text so far, under its marker the first time.
                func close() {
                    guard !paragraphs.isEmpty || !marked else { return }
                    entries.append(ListEntry(marker: marked ? "" : marker, depth: depth, paragraphs: paragraphs.isEmpty ? [[]] : paragraphs))
                    paragraphs = []
                    marked = true
                }
                func breakFor(_ block: MarkdownBlock) {
                    close()
                    if !entries.isEmpty { blocks.append(.list(entries)) }
                    entries = []
                    blocks.append(block)
                }
                for child in item.children {
                    if let inner = child as? ListItemContainer {
                        close()
                        walk(inner, depth: depth + 1)
                    } else if !rich, let paragraph = child as? Paragraph, let parts = separated(paragraph, depth: depth + 1, spans: spans) {
                        for part in parts {
                            if case .paragraph(let runs) = part { paragraphs.append(runs) } else { breakFor(part) }
                        }
                    } else if let paragraph = child as? Paragraph {
                        for part in paragraphBlocks(paragraph, depth: depth + 1, rich: rich, spans: spans) {
                            if case .paragraph(let runs) = part { paragraphs.append(runs) } else { breakFor(part) }
                        }
                    } else if let code = child as? CodeBlock {
                        breakFor(self.code(code, depth: depth + 1, spans: spans))
                    } else if let table = child as? Table {
                        breakFor(self.table(table, depth: depth + 1, rich: rich, spans: spans))
                    } else {
                        paragraphs.append([InlineRun(MathBlocks.restore(child.format(), spans: spans))])
                    }
                }
                close()
            }
        }
        walk(list, depth: 0)
        if !entries.isEmpty { blocks.append(.list(entries)) }
        return blocks
    }

    /// A list with nothing but files shown or named in it, an item each.
    private static func mediaList(_ list: ListItemContainer, spans: [MathBlocks.Span] = []) -> [MarkdownBlock]? {
        var blocks: [MarkdownBlock] = []
        for item in list.listItems {
            guard item.childCount == 1, let paragraph = item.child(at: 0) as? Paragraph, let refs = media(paragraph, spans: spans) else { return nil }
            blocks += refs.map { .media([$0]) }
        }
        return blocks.isEmpty ? nil : blocks
    }

    /// What a paragraph shows when that is all it does: images, or what names a picture, video,
    /// sound or PDF on its own (a link, inline code, a bare path), after a short label at most.
    /// An agent told to write an image may still give the path. Anything else in it, and it is not
    /// all media (`separated`). An address on the web shows only as an image: a link to one is a
    /// page as often as a file, such as a Wikimedia Commons file page ending in .jpg.
    private static func media(_ paragraph: Paragraph, spans: [MathBlocks.Span] = []) -> [MediaRef]? {
        var refs: [MediaRef] = []
        var label = ""
        func named(_ source: String, alt: String) -> MediaRef? {
            guard !source.isEmpty, let kind = MediaKind.of(source), kind.showsFromName else { return nil }
            let ref = MediaRef(source: source, alt: alt.isEmpty ? label : alt, kind: kind)
            return ref.isWeb ? nil : ref
        }
        for child in paragraph.children {
            switch child {
            case let image as Markdown.Image:
                guard let source = image.source, !source.isEmpty else { return nil }
                refs.append(MediaRef(source: source, alt: image.plainText.isEmpty ? label : image.plainText, kind: imageKind(source)))
            case let link as Markdown.Link:
                guard let ref = named(link.destination ?? "", alt: link.plainText == link.destination ? "" : link.plainText) else { return nil }
                refs.append(ref)
            case let code as InlineCode:
                guard let ref = named(MathBlocks.restore(code.code, spans: spans), alt: "") else { return nil }
                refs.append(ref)
            case let text as Markdown.Text:
                if !spans.isEmpty, text.string.contains(MathBlocks.tokenPrefix) { return nil }
                let words = text.string.trimmingCharacters(in: .whitespaces)
                if words.isEmpty { continue }
                if refs.isEmpty, label.isEmpty, let last = words.last, last == ":" || last == "：", words.count <= 24, !words.contains(" ") {
                    label = String(words.dropLast())
                } else if refs.isEmpty, label.isEmpty, let split = labelled(words), let ref = named(split.path, alt: split.label) {
                    refs.append(ref)
                } else if let ref = named(words, alt: ""), !words.contains(" ") {
                    refs.append(ref)
                } else {
                    return nil
                }
            case is SoftBreak, is LineBreak:
                continue
            default:
                return nil
            }
        }
        return refs.isEmpty ? nil : refs
    }

    /// A paragraph with images among its words, each coming out as a block where it stands: an
    /// agent often writes a picture with its caption on the next line, which Markdown takes as one
    /// paragraph, and the picture would be lost to its alt text.
    private static func separated(_ paragraph: Paragraph, depth: Int = 0, spans: [MathBlocks.Span] = []) -> [MarkdownBlock]? {
        guard paragraph.children.contains(where: { $0 is Markdown.Image }) else { return nil }
        var blocks: [MarkdownBlock] = []
        var words: [InlineMarkup] = []
        func isBlank(_ markup: InlineMarkup) -> Bool {
            if markup is SoftBreak || markup is LineBreak || isBreak(markup) { return true }
            return (markup as? Markdown.Text)?.string.trimmingCharacters(in: .whitespaces).isEmpty == true
        }
        func close() {
            while let first = words.first, isBlank(first) { words.removeFirst() }
            while let last = words.last, isBlank(last) { words.removeLast() }
            for var part in paragraphBlocks(Paragraph(words), depth: depth, spans: spans) {
                if case .paragraph(var runs) = part {
                    // The space that stood between the words and the picture has nothing to part now.
                    if let first = runs.first, first.math == nil, !first.code { runs[0].text = String(first.text.drop { $0 == " " }) }
                    if let last = runs.last, last.math == nil, !last.code, last.text.hasSuffix(" ") {
                        runs[runs.count - 1].text = String(last.text.reversed().drop { $0 == " " }.reversed())
                    }
                    part = .paragraph(runs)
                }
                blocks.append(part)
            }
            words = []
        }
        for child in paragraph.children {
            if let image = child as? Markdown.Image, let source = image.source, !source.isEmpty {
                close()
                blocks.append(.media([MediaRef(source: source, alt: image.plainText, kind: imageKind(source))]))
            } else if let word = child as? InlineMarkup {
                words.append(word)
            }
        }
        close()
        return blocks
    }

    /// `label: path` written as one piece of text.
    private static func labelled(_ words: String) -> (label: String, path: String)? {
        guard let colon = words.firstIndex(where: { $0 == ":" || $0 == "：" }), words.distance(from: words.startIndex, to: colon) <= 24 else { return nil }
        let label = String(words[..<colon])
        let path = words[words.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        return label.contains(" ") || label.contains("/") || path.contains(" ") || path.isEmpty || path.hasPrefix("//") ? nil : (label, path)
    }

    /// What an image names: by its extension; a web address or inline data without one is a
    /// picture, as is usual for images, and a file named this way with another extension is a file.
    private static func imageKind(_ source: String) -> MediaKind {
        if let kind = MediaKind.of(source) { return kind }
        let lowered = source.lowercased()
        return lowered.hasPrefix("http://") || lowered.hasPrefix("https://") || lowered.hasPrefix("data:") ? .image : .file
    }

    private static func joined(_ groups: [[InlineRun]]) -> [InlineRun] {
        var result: [InlineRun] = []
        for group in groups where !group.isEmpty {
            if !result.isEmpty { result.append(InlineRun("\n")) }
            result += group
        }
        return result
    }

    private struct Style { var bold = false, italic = false, strike = false, link: String? = nil }

    private enum InlinePart {
        case run(InlineRun)
        case displayMath(latex: String, raw: String)
    }

    /// `rich`, for a document: a picture stands in the line where it is written, and tags written
    /// in the line (`<img>`, `<br>`, `<a>`, `<b>`) do as HTML says instead of showing. In an answer
    /// only `<br>` does, the one way to break a line inside a table's cell.
    static func inline(_ markup: Markup, rich: Bool = false, spans: [MathBlocks.Span] = []) -> [InlineRun] {
        inlineParts(markup, rich: rich, spans: spans).map { part in
            switch part {
            case .run(let run): run
            case .displayMath(let latex, let raw): InlineRun(raw, math: latex)
            }
        }
    }

    private static func inlineParts(_ markup: Markup, rich: Bool = false, spans: [MathBlocks.Span] = []) -> [InlinePart] {
        var parts: [InlinePart] = []
        // What the tags in the line have turned on so far, on top of the Markdown's.
        var tagged = InlineRun("")
        // A `<br>` just before, in an answer: the space or the line's own end after it adds nothing.
        var broken = false
        func walk(_ node: Markup, _ outer: Style) {
            var style = outer
            if tagged.bold { style.bold = true }
            if tagged.italic { style.italic = true }
            if tagged.strike { style.strike = true }
            if let link = tagged.link { style.link = link }
            let afterBreak = broken
            broken = false
            switch node {
            case is SoftBreak where afterBreak:
                break
            case let text as Markdown.Text where afterBreak:
                appendMathAware(String(text.string.drop { $0 == " " }), style)
            case let text as Markdown.Text:
                if tagged.code {
                    parts.append(.run(InlineRun(MathBlocks.restore(text.string, spans: spans), bold: style.bold, italic: style.italic, code: true, strike: style.strike, link: style.link)))
                } else {
                    appendMathAware(text.string, style)
                }
            case let code as InlineCode:
                parts.append(.run(InlineRun(MathBlocks.restore(code.code, spans: spans), bold: style.bold, italic: style.italic, code: true, strike: style.strike, link: style.link)))
            case is SoftBreak where rich:
                append(" ", style)
            case is SoftBreak, is LineBreak:
                append("\n", style)
            case let html as InlineHTML where rich:
                guard let tag = HTMLTag(html.rawHTML[...]) else { return }
                tag.apply(to: &tagged)
                if tag.name == "br" { append("\n", style) }
                if let image = tag.image { picture(image, style) }
            case is InlineHTML where isBreak(node):
                append("\n", style)
                broken = true
            case let html as InlineHTML:
                append(MathBlocks.restore(html.rawHTML, spans: spans), style)
            case let image as Markdown.Image where rich && (MediaKind.of(image.source ?? "") ?? .image) == .image && image.source?.isEmpty == false:
                picture(InlineImage(source: image.source ?? "", alt: image.plainText), style)
            case let image as Markdown.Image where rich:
                // A video, a sound or a PDF is a link to where it opens.
                var linked = style
                linked.link = image.source
                append(image.plainText.isEmpty ? (image.source ?? "") : image.plainText, linked)
            case let image as Markdown.Image:
                append(image.plainText.isEmpty ? (image.source ?? "") : image.plainText, style)
            default:
                var next = style
                if node is Strong { next.bold = true }
                if node is Emphasis { next.italic = true }
                if node is Strikethrough { next.strike = true }
                if let link = node as? Markdown.Link { next.link = link.destination }
                for child in node.children { walk(child, next) }
            }
        }
        func picture(_ image: InlineImage, _ style: Style) {
            parts.append(.run(InlineRun(MarkdownDocument.imageMark, bold: style.bold, italic: style.italic, link: style.link, image: image)))
        }
        func appendMathAware(_ text: String, _ style: Style) {
            guard !spans.isEmpty, text.contains(MathBlocks.tokenPrefix) else { return append(text, style) }
            for piece in MathBlocks.splitTokens(text, spans: spans) {
                switch piece {
                case .text(let s): append(s, style)
                case .span(let span) where span.display: parts.append(.displayMath(latex: span.latex, raw: span.raw))
                case .span(let span): parts.append(.run(InlineRun(span.raw, bold: style.bold, italic: style.italic, strike: style.strike, link: style.link, math: span.latex)))
                }
            }
        }
        func append(_ text: String, _ style: Style) {
            if case .run(var last)? = parts.last, !last.code, last.image == nil, last.math == nil, last.bold == style.bold, last.italic == style.italic,
               last.strike == style.strike, last.link == style.link {
                last.text += text
                parts[parts.count - 1] = .run(last)
            } else {
                parts.append(.run(InlineRun(text, bold: style.bold, italic: style.italic, strike: style.strike, link: style.link)))
            }
        }
        for child in markup.children { walk(child, Style()) }
        // One that ends the text has no line after it.
        if broken, case .run(var last)? = parts.last, last.text.hasSuffix("\n") {
            last.text.removeLast()
            parts.removeLast()
            if !last.text.isEmpty { parts.append(.run(last)) }
        }
        return parts
    }
}
