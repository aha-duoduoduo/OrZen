import Foundation
import Markdown

/// A picture inside a line of a document, at its own size or the width written for it.
public struct InlineImage: Sendable, Equatable, Hashable {
    public var source: String
    public var alt: String
    public var width: Double?

    public init(source: String, alt: String, width: Double? = nil) {
        self.source = source; self.alt = alt; self.width = width
    }
}

/// One block of a document, as `MarkdownBlock`, and which way a `<div align>` around it sets it.
public struct DocumentBlock: Sendable, Equatable {
    public var block: MarkdownBlock
    public var alignment: TableAlignment

    public init(_ block: MarkdownBlock, alignment: TableAlignment = .leading) {
        self.block = block; self.alignment = alignment
    }
}

/// A Markdown file read as a whole, unlike an answer: pictures stay in their lines, with what a
/// README writes in HTML (a centered title, badges, sized pictures, links, tables) read as it means.
public enum MarkdownDocument {
    /// The character a picture stands in the text as.
    public static let imageMark = "\u{FFFC}"

    public static func parse(_ text: String) -> [DocumentBlock] {
        let protected = MathBlocks.protect(text)
        let spans = protected.spans
        var reader = HTMLReader()
        var blocks: [DocumentBlock] = []
        for child in Document(parsing: MarkdownBlocks.closingEmphasis(protected.text), options: [.disableSmartOpts]).children {
            if let html = child as? HTMLBlock {
                reader.read(MathBlocks.restore(html.rawHTML, spans: spans))
                blocks += reader.take()
                continue
            }
            reader.closeTable()
            blocks += reader.take()
            let parsed: [MarkdownBlock]
            if let list = child as? ListItemContainer {
                parsed = MarkdownBlocks.listBlocks(list, rich: true, spans: spans)
            } else if let paragraph = child as? Paragraph {
                parsed = MarkdownBlocks.paragraphBlocks(paragraph, depth: 0, rich: true, spans: spans)
            } else {
                parsed = MarkdownBlocks.block(child, rich: true, spans: spans).map { [$0] } ?? []
            }
            blocks += parsed.map { DocumentBlock($0, alignment: reader.alignment) }
        }
        reader.closeTable()
        reader.flush()
        return blocks + reader.take()
    }

    /// The address GitHub gives a heading, which a README's own links are written for.
    public static func slug(_ text: String) -> String {
        String(text.lowercased().compactMap { character -> Character? in
            if character == " " { return "-" }
            return character.isLetter || character.isNumber || character == "-" || character == "_" ? character : nil
        })
    }

    /// A picture's width as HTML writes it: pixels, not a share of the page.
    static func pixels(_ value: String?) -> Double? {
        guard let value, !value.hasSuffix("%") else { return nil }
        return Double(value.replacingOccurrences(of: "px", with: "").trimmingCharacters(in: .whitespaces))
    }

    private static let entities = ["lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": "\u{00A0}", "middot": "·", "amp": "&"]

    /// HTML's own words for characters, each read once: `&amp;#65;` is `&#65;`, not `A`.
    static func decoded(_ text: String) -> String {
        guard text.contains("&") else { return text }
        return text.replacing(/&(?:#([xX]?)([0-9a-fA-F]+)|([a-zA-Z]+));/) { match in
            if let name = match.output.3 { return entities[String(name)] ?? String(match.output.0) }
            guard let digits = match.output.2 else { return String(match.output.0) }
            let radix = match.output.1?.isEmpty == false ? 16 : 10
            return UInt32(digits, radix: radix).flatMap(Unicode.Scalar.init).map { String($0) } ?? String(match.output.0)
        }
    }
}

/// A tag as HTML writes it.
struct HTMLTag {
    var name: String
    var closes: Bool
    var attributes: [String: String]

    init?(_ written: Substring) {
        guard let match = written.wholeMatch(of: /<(\/?)([a-zA-Z][\w-]*)([\s\S]*?)\/?>/) else { return nil }
        name = match.output.2.lowercased()
        closes = !match.output.1.isEmpty
        attributes = [:]
        for found in match.output.3.matches(of: /([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/) {
            attributes[found.output.1.lowercased()] = MarkdownDocument.decoded(String(found.output.2 ?? found.output.3 ?? found.output.4 ?? ""))
        }
    }

    var image: InlineImage? {
        guard name == "img", let source = attributes["src"], !source.isEmpty else { return nil }
        return InlineImage(source: source, alt: attributes["alt"] ?? "", width: MarkdownDocument.pixels(attributes["width"]))
    }

    /// How a run of text changes inside this tag, for those that say so.
    func apply(to run: inout InlineRun) {
        switch name {
        case "b", "strong": run.bold = !closes
        case "i", "em": run.italic = !closes
        case "s", "del", "strike": run.strike = !closes
        case "code", "kbd": run.code = !closes
        case "a": run.link = closes ? nil : attributes["href"]
        default: break
        }
    }
}

/// Reads the HTML in a document, block by block: a `<div>` opened in one block may close several
/// later, around Markdown.
struct HTMLReader {
    private static var tags: Regex<Substring> { /<!--[\s\S]*?-->|<\/?[a-zA-Z][\w-]*(?:[^>"']|"[^"]*"|'[^']*')*>/  }
    private static let breaking: Set<String> = ["p", "div", "center", "section", "article", "header", "footer", "h1", "h2", "h3", "h4", "h5", "h6",
                                                "ul", "ol", "li", "details", "summary", "blockquote", "figure", "figcaption", "dl", "dt", "dd"]

    /// Each open block tag with the alignment it gave, if any: a closing tag ends its own, so an inner
    /// `<div>` closing does not end the outer one's centering.
    private var aligned: [(tag: String, alignment: TableAlignment?)] = []
    private var blocks: [DocumentBlock] = []
    private var runs: [InlineRun] = []
    private var style = InlineRun("")
    private var heading: Int?
    private var table: Table?

    private struct Table {
        var header: [[InlineRun]] = []
        var rows: [[[InlineRun]]] = []
        var row: [[InlineRun]] = []
        var alignments: [TableAlignment] = []
        var rowIsHeader = false
        var cellOpen = false
    }

    var alignment: TableAlignment { aligned.last(where: { $0.alignment != nil })?.alignment ?? .leading }

    mutating func take() -> [DocumentBlock] {
        defer { blocks = [] }
        return blocks
    }

    mutating func read(_ html: String) {
        var rest = html[...]
        while let match = rest.firstMatch(of: Self.tags) {
            text(rest[..<match.range.lowerBound])
            rest = rest[match.range.upperBound...]
            guard let tag = HTMLTag(match.output) else { continue }
            // What these hold is not text to read, or is read as it stands.
            if !tag.closes, ["script", "style", "pre"].contains(tag.name) {
                let inside: Substring
                if let end = rest.range(of: "</\(tag.name)>", options: .caseInsensitive) {
                    inside = rest[..<end.lowerBound]
                    rest = rest[end.upperBound...]
                } else {
                    inside = rest
                    rest = ""
                }
                if tag.name == "pre" {
                    flush()
                    let code = inside.replacing(Self.tags, with: "")
                    blocks.append(DocumentBlock(.code(language: nil, text: MarkdownDocument.decoded(String(code)).trimmingCharacters(in: .newlines)), alignment: .leading))
                }
                continue
            }
            handle(tag)
        }
        text(rest)
    }

    private mutating func text(_ written: Substring) {
        // As a browser does: a run of spaces and line breaks is one space, none at a line's start.
        var words = MarkdownDocument.decoded(written.replacing(/\s+/, with: " ").description)
        if runs.isEmpty || runs.last?.text.last == "\n" { words = String(words.drop { $0 == " " }) }
        guard !words.isEmpty else { return }
        var run = style
        run.text = words
        append(run)
    }

    private mutating func append(_ run: InlineRun) {
        if var last = runs.last, last.image == nil, run.image == nil, !run.code, !last.code, last.bold == run.bold, last.italic == run.italic,
           last.strike == run.strike, last.link == run.link {
            last.text += run.text
            runs[runs.count - 1] = last
        } else {
            runs.append(run)
        }
    }

    private mutating func handle(_ tag: HTMLTag) {
        tag.apply(to: &style)
        switch tag.name {
        case "br":
            var line = style
            line.text = "\n"
            append(line)
        case "img":
            guard let image = tag.image else { return }
            var run = style
            run.text = MarkdownDocument.imageMark
            run.image = image
            append(run)
        case "hr":
            flush()
            blocks.append(DocumentBlock(.rule, alignment: alignment))
        case "table" where !tag.closes:
            flush()
            table = Table()
        case "table":
            closeTable()
        case "tr" where table != nil:
            closeCell()
            closeRow()
            table?.rowIsHeader = false
        case "td" where table != nil, "th" where table != nil:
            closeCell()
            guard !tag.closes else { return }
            if tag.name == "th" { table?.rowIsHeader = true }
            table?.cellOpen = true
            if let table, table.row.count >= table.alignments.count { self.table?.alignments.append(Self.alignment(tag) ?? .leading) }
        case _ where Self.breaking.contains(tag.name) && table == nil:
            flush()
            if tag.closes {
                if let index = aligned.lastIndex(where: { $0.tag == tag.name }) { aligned.remove(at: index) }
                if tag.name == "summary" { style.bold = false }
                if tag.name.hasPrefix("h"), tag.name.count == 2 { heading = nil }
                return
            }
            aligned.append((tag.name, Self.alignment(tag)))
            if tag.name.count == 2, tag.name.hasPrefix("h"), let level = Int(tag.name.dropFirst()) { heading = level }
            if tag.name == "summary" { style.bold = true }
            if tag.name == "li" { append(InlineRun("• ")) }
        default:
            break
        }
    }

    private static func alignment(_ tag: HTMLTag) -> TableAlignment? {
        if tag.name == "center" { return .center }
        switch tag.attributes["align"]?.lowercased() {
        case "center": return .center
        case "right": return .trailing
        case "left": return .leading
        default: return nil
        }
    }

    /// What has been read so far ends a paragraph or a heading.
    mutating func flush() {
        defer { runs = [] }
        while let last = runs.last, last.image == nil, last.text.allSatisfy(\.isWhitespace) { runs.removeLast() }
        if let last = runs.last, last.image == nil {
            runs[runs.count - 1].text = String(last.text.reversed().drop(while: \.isWhitespace).reversed())
        }
        guard !runs.isEmpty else { return }
        blocks.append(DocumentBlock(heading.map { .heading(level: $0, runs) } ?? .paragraph(runs), alignment: alignment))
    }

    private mutating func closeCell() {
        guard table?.cellOpen == true else { return }
        while let last = runs.last, last.image == nil, last.text.allSatisfy(\.isWhitespace) { runs.removeLast() }
        table?.row.append(runs)
        table?.cellOpen = false
        runs = []
    }

    private mutating func closeRow() {
        guard let row = table?.row, !row.isEmpty else { return }
        if table?.rowIsHeader == true, table?.header.isEmpty == true { table?.header = row } else { table?.rows.append(row) }
        table?.row = []
    }

    /// A table ends, at its closing tag or where Markdown takes over before it.
    mutating func closeTable() {
        guard table != nil else { return }
        closeCell()
        closeRow()
        guard let table else { return }
        self.table = nil
        runs = []
        guard !table.header.isEmpty || !table.rows.isEmpty else { return }
        blocks.append(DocumentBlock(.table(alignments: table.alignments, header: table.header, rows: table.rows), alignment: .leading))
    }
}
