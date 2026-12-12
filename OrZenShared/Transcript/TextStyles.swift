#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// Attributed text for the transcript. Colors are dynamic, so a string built once draws right in
/// both appearances. Safe on any thread: transcript builds run in the background.
enum TextStyles {
    static func paragraph(line: CGFloat, spacing: CGFloat = 0, indent: CGFloat = 0, firstIndent: CGFloat? = nil,
                          tabs: [CGFloat] = [], wrap: NSLineBreakMode = .byWordWrapping, tail: CGFloat = 0) -> NSParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.minimumLineHeight = line
        style.maximumLineHeight = line
        style.paragraphSpacing = spacing
        style.headIndent = indent
        style.firstLineHeadIndent = firstIndent ?? indent
        style.tailIndent = -tail
        style.lineBreakMode = wrap
        style.tabStops = tabs.map { NSTextTab(textAlignment: .left, location: $0) }
        style.defaultTabInterval = 28
        return style
    }

    /// TextKit puts the extra height of a fixed line above the glyphs; this lifts them to the middle.
    static func lift(_ font: PlatformFont, line: CGFloat) -> CGFloat {
        max(0, (line - (font.ascender - font.descender + font.leading)) / 2)
    }

    static func attributes(font: PlatformFont, color: PlatformColor, line: CGFloat, paragraph: NSParagraphStyle? = nil) -> [NSAttributedString.Key: Any] {
        [.font: font, .foregroundColor: color, .baselineOffset: lift(font, line: line),
         .paragraphStyle: paragraph ?? Self.paragraph(line: line)]
    }

    // MARK: Inline text

    /// Marks a picture's place in a document's line, with the `InlineImage` to show there.
    static let imageKey = NSAttributedString.Key("OrZenInlineImage")
    /// Keeps the original raw LaTeX text on a rendered formula attachment, so copying restores it.
    static let mathSourceKey = NSAttributedString.Key("OrZenMathSource")
    /// Marks a word of code inside a sentence; the text view draws its rounded fill.
    static let codeKey = NSAttributedString.Key("OrZenInlineCode")
    /// The fill reaches this far past a word of code on each side; the space comes from kerning,
    /// so copied text stays as written.
    static let codePadding: CGFloat = 4
    /// Full-width punctuation set to the left of its box, as Simplified Chinese sets it.
    static let leftPunctuation: Set<Character> = ["，", "。", "、", "：", "；", "！", "？", "）", "》", "」", "』"]

    /// What marks a link. The Mac's text view clicks on `.link` and is told how it looks; the phone
    /// draws with a bare layout manager, which would set a `.link` in the system's blue, with a line
    /// of its own, whatever the text's color.
    #if os(macOS)
    static let linkKey = NSAttributedString.Key.link
    #else
    static let linkKey = NSAttributedString.Key("orzen.link")
    #endif

    /// `strong` is the color of bold runs: brighter than the text around them.
    static func inline(_ runs: [InlineRun], font: PlatformFont, color: PlatformColor, strong: PlatformColor? = nil, line: CGFloat,
                       paragraph: NSParagraphStyle) -> NSMutableAttributedString {
        // Inline formulas taller than the fixed reading line (fractions, sums) need room to grow
        // without clipping; paragraphs without math keep the exact fixed line height.
        let effectiveParagraph: NSParagraphStyle
        if runs.contains(where: { $0.math != nil }), let copy = paragraph.mutableCopy() as? NSMutableParagraphStyle {
            copy.maximumLineHeight = 0
            effectiveParagraph = copy
        } else {
            effectiveParagraph = paragraph
        }
        let result = NSMutableAttributedString()
        for run in runs {
            var runFont = font
            var runColor = color
            if run.code {
                runFont = .monospacedSystemFont(ofSize: font.pointSize - 1.5, weight: .regular)
            } else if run.bold {
                runFont = .systemFont(ofSize: font.pointSize, weight: .semibold)
                runColor = strong ?? color
            }
            if run.italic { runFont = runFont.italic }
            // A word of code ended just before: punctuation drawn to the left of its box sits right
            // against the fill, so it gets a little more room.
            if !run.code, let first = run.text.first, Self.leftPunctuation.contains(first), result.length > 0,
               result.attribute(codeKey, at: result.length - 1, effectiveRange: nil) != nil {
                let range = NSRange(location: result.length - 1, length: 1)
                let kern = (result.attribute(.kern, at: range.location, effectiveRange: nil) as? CGFloat) ?? 0
                result.addAttribute(.kern, value: kern + 3, range: range)
            }
            var attributes: [NSAttributedString.Key: Any] = [
                .font: runFont, .foregroundColor: runColor, .paragraphStyle: effectiveParagraph, .baselineOffset: lift(runFont, line: line)
            ]
            if run.strike { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            // Kept as written: a path with spaces or Chinese in it is no web address, but still a link.
            if let link = run.link, !link.isEmpty { attributes[linkKey] = link }
            if let image = run.image { attributes[imageKey] = image }
            if let latex = run.math, let attachment = MathRenderer.inlineAttachment(latex, font: runFont, color: runColor) {
                attributes[mathSourceKey] = run.text
                let piece = NSMutableAttributedString(attachment: attachment)
                piece.addAttributes(attributes, range: NSRange(location: 0, length: piece.length))
                result.append(piece)
                continue
            }
            guard run.code, !run.text.isEmpty else {
                result.append(NSAttributedString(string: run.text, attributes: attributes))
                continue
            }
            attributes[codeKey] = true
            // Room for the fill: after the character before, and after the code's last character.
            let text = result.string
            // Punctuation drawn to the left of its box leaves its right half blank: room enough.
            if let before = text.last, !before.isNewline, !Self.leftPunctuation.contains(before) {
                let range = NSRange(location: result.length - 1, length: 1)
                let kern = (result.attribute(.kern, at: range.location, effectiveRange: nil) as? CGFloat) ?? 0
                result.addAttribute(.kern, value: kern + codePadding + (before.isWhitespace ? 0 : 2), range: range)
            }
            let code = NSMutableAttributedString(string: run.text, attributes: attributes)
            code.addAttribute(.kern, value: codePadding + 2, range: NSRange(location: code.length - 1, length: 1))
            result.append(code)
        }
        return result
    }

    static func plain(_ text: String, font: PlatformFont, color: PlatformColor, line: CGFloat, paragraph: NSParagraphStyle? = nil) -> NSAttributedString {
        NSAttributedString(string: text, attributes: attributes(font: font, color: color, line: line, paragraph: paragraph))
    }

    // MARK: Blocks

    /// What markdown is set in: an answer's reading size, or the smaller, quieter text of an
    /// opened step, inside its box's padding.
    struct Prose: Sendable {
        var size: CGFloat
        var line: CGFloat
        var color: PlatformColor
        var strong: PlatformColor
        var left: CGFloat = 0
        var right: CGFloat = 0

        static var read: Prose { Prose(size: Theme.readSize, line: Theme.readLine, color: Theme.t1, strong: Theme.t1) }
        static func detail(left: CGFloat) -> Prose {
            Prose(size: Theme.metaSize, line: Theme.metaLine, color: Theme.t2, strong: Theme.t1, left: left, right: DetailMetrics.padding.right)
        }

        func font(_ weight: PlatformFont.Weight = .regular) -> PlatformFont { .systemFont(ofSize: size, weight: weight) }
        func paragraph(spacing: CGFloat = 0, indent: CGFloat = 0, firstIndent: CGFloat? = nil, tabs: [CGFloat] = [],
                       line: CGFloat? = nil, wrap: NSLineBreakMode = .byWordWrapping) -> NSParagraphStyle {
            TextStyles.paragraph(line: line ?? self.line, spacing: spacing, indent: left + indent, firstIndent: left + (firstIndent ?? indent),
                                 tabs: tabs.map { left + $0 }, wrap: wrap, tail: right)
        }
    }

    /// A line that opens with code starts its letters inside the fill, the fill at the text's edge.
    private static func opening(_ runs: [InlineRun]) -> CGFloat { runs.first?.code == true ? codePadding : 0 }

    static func block(_ block: MarkdownBlock, in prose: Prose = .read) -> NSAttributedString {
        let line = prose.line
        switch block {
        case .paragraph(let runs):
            return inline(runs, font: prose.font(), color: prose.color, strong: prose.strong, line: line,
                          paragraph: prose.paragraph(firstIndent: opening(runs)))
        case .heading(let level, let runs):
            // Headings keep the reading line's rhythm: a size up, a line that fits it. In a step's
            // box they only turn bold.
            let reading = prose.size == Theme.readSize
            // The first level a clear step over the second, which is itself one over the text.
            let h1 = (20 * Theme.fontScale * 2).rounded() / 2
            let h2 = (16 * Theme.fontScale * 2).rounded() / 2
            let size: CGFloat = !reading ? prose.size : level <= 1 ? h1 : level == 2 ? h2 : Theme.readSize + 0.5
            let headingLine = !reading ? line : level <= 1 ? line + (4 * Theme.fontScale).rounded() : level == 2 ? line + (2 * Theme.fontScale).rounded() : line
            return inline(runs, font: .systemFont(ofSize: size, weight: .semibold), color: Theme.t1, line: headingLine,
                          paragraph: prose.paragraph(firstIndent: opening(runs), line: headingLine))
        case .quote(let runs):
            let quoted = NSMutableAttributedString(attributedString: inline(runs, font: prose.font(), color: Theme.t2, strong: prose.color, line: line,
                                                                           paragraph: prose.paragraph(indent: 14)))
            quoted.addAttribute(quoteKey, value: true, range: NSRange(location: 0, length: quoted.length))
            return quoted
        case .list(let entries):
            let result = NSMutableAttributedString()
            let numbers = PlatformFont.monospacedDigitSystemFont(ofSize: prose.size, weight: .regular)
            for (index, entry) in entries.enumerated() {
                let indent = listIndent(entry.depth)
                // Bullets and numbers alike, on the steps' text column; ten and up need more room.
                let textIndent = entry.marker.count > 2 ? indent + 28 : listIndent(entry.depth + 1)
                let bullet = entry.marker == "•"
                // A bullet on the middle of the steps' icons; a number starts where they do.
                let markerIndent = indent + (bullet ? ((Theme.stepIcon - ceil(("•" as NSString).size(withAttributes: [.font: prose.font()]).width)) / 2).rounded() : 0)
                var style = prose.paragraph()
                for (number, runs) in entry.paragraphs.enumerated() {
                    let lastOfEntry = number == entry.paragraphs.count - 1
                    let spacing: CGFloat = lastOfEntry ? (index == entries.count - 1 ? 0 : 6) : 4
                    // The first paragraph hangs its marker; the others start where its text does.
                    style = prose.paragraph(spacing: spacing, indent: textIndent, firstIndent: number == 0 ? markerIndent : textIndent, tabs: [textIndent])
                    if number == 0 {
                        let marker = NSMutableAttributedString(attributedString: plain(entry.marker + "\t", font: bullet ? prose.font() : numbers,
                                                                                       color: bullet ? Theme.t3 : Theme.t2, line: line, paragraph: style))
                        marker.addAttribute(listMarkerKey, value: entry.depth, range: NSRange(location: 0, length: marker.length))
                        result.append(marker)
                    } else {
                        result.append(plain("\n", font: prose.font(), color: prose.color, line: line, paragraph: style))
                    }
                    // A line break inside a paragraph keeps the hanging indent.
                    let lines = runs.map { run -> InlineRun in
                        guard run.math == nil else { return run }
                        var run = run
                        run.text = run.text.replacingOccurrences(of: "\n", with: "\u{2028}")
                        return run
                    }
                    result.append(inline(lines, font: prose.font(), color: prose.color, strong: prose.strong, line: line, paragraph: style))
                }
                if index < entries.count - 1 { result.append(plain("\n", font: prose.font(), color: prose.color, line: line, paragraph: style)) }
            }
            return result
        case .media(let refs):
            return inline([InlineRun(refs.map(\.name).joined(separator: "  "))], font: prose.font(), color: Theme.t2, line: line, paragraph: prose.paragraph())
        case .code(let language, let text, _):
            guard prose.size != Theme.readSize else { return code(text) }
            // Inside a step's box: the code's lines, wrapped to the box, colored as code blocks are.
            let string = NSMutableAttributedString(attributedString: plain(text, font: Theme.mono, color: Theme.t1, line: line,
                                                                           paragraph: prose.paragraph()))
            CodeHighlighter.color(string, language: language)
            return string
        case .table(_, let header, let rows, _):
            guard prose.size != Theme.readSize else { return NSAttributedString() }
            // Inside a step's box a table reads as its rows, the header bold.
            let result = NSMutableAttributedString()
            for (index, row) in (header.isEmpty ? rows : [header] + rows).enumerated() {
                if index > 0 { result.append(plain("\n", font: prose.font(), color: prose.color, line: line, paragraph: prose.paragraph())) }
                let cells = row.map { $0.map(\.text).joined() }.joined(separator: " · ")
                let head = index == 0 && !header.isEmpty
                result.append(plain(cells, font: prose.font(head ? .semibold : .regular), color: head ? Theme.t1 : prose.color,
                                    line: line, paragraph: prose.paragraph()))
            }
            return result
        case .math(let latex, let raw, let depth):
            guard prose.size != Theme.readSize else { return NSAttributedString() }
            let style = NSMutableParagraphStyle()
            style.setParagraphStyle(prose.paragraph(indent: listIndent(depth)))
            style.maximumLineHeight = 0
            if let attachment = MathRenderer.displayAttachment(latex, fontSize: MathRenderer.displayFontSize(for: prose.size), color: prose.color) {
                let piece = NSMutableAttributedString(attachment: attachment)
                piece.addAttributes([.font: prose.font(), .foregroundColor: prose.color, .paragraphStyle: style, mathSourceKey: raw],
                                    range: NSRange(location: 0, length: piece.length))
                return piece
            }
            return plain(raw, font: prose.font(), color: prose.color, line: line, paragraph: prose.paragraph(indent: listIndent(depth)))
        case .rule:
            return NSAttributedString()
        }
    }

    /// Where the text of a list item at `depth - 1` starts: a code block or table the item holds
    /// is set in as far.
    /// A level is a step's icon and the space after it, so a list's text stands on the steps'
    /// text column (at 20 a level it stood 2 points short of it).
    static func listIndent(_ depth: Int) -> CGFloat { CGFloat(depth) * (Theme.stepIcon + 8) }

    /// Markdown as one text, its blocks a short space apart: a plan or a subagent's report in a
    /// step's box.
    static func prose(_ text: String, in prose: Prose) -> NSAttributedString {
        let result = NSMutableAttributedString()
        // An empty line of a few points between blocks.
        let gap = plain("\n", font: .systemFont(ofSize: 2), color: prose.color, line: 6, paragraph: paragraph(line: 6))
        for block in MarkdownBlocks.parse(text) {
            let string = Self.block(block, in: prose)
            guard string.length > 0 else { continue }
            if result.length > 0 {
                result.append(plain("\n", font: prose.font(), color: prose.color, line: prose.line, paragraph: prose.paragraph()))
                result.append(gap)
            }
            result.append(string)
        }
        return result
    }

    static func code(_ text: String, language: String? = nil) -> NSAttributedString {
        let string = NSMutableAttributedString(attributedString: plain(text, font: Theme.mono, color: Theme.t1, line: Theme.codeLine,
                                                                       paragraph: paragraph(line: Theme.codeLine, wrap: .byClipping)))
        CodeHighlighter.color(string, language: language)
        return string
    }

    /// Marks a line of a change with the tint drawn behind it across the whole box.
    static let tintKey = NSAttributedString.Key("OrZenLineTint")
    /// Marks quoted lines, drawn beside a bar.
    static let quoteKey = NSAttributedString.Key("OrZenQuote")
    /// Marks a list entry's bullet or number and the tab after it, by how deep the entry is.
    static let listMarkerKey = NSAttributedString.Key("OrZenListMarker")

    /// An opened step: its title line, then the text, cut after the first lines while folded. The
    /// text spans the whole box and keeps its padding as indents, so a change's lines can sit on a
    /// tint that reaches the box's edges: added, removed.
    static func detail(_ detail: StepDetail) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let line = Theme.metaLine
        let font = detail.style == .prose ? Theme.meta() : Theme.mono
        func style(wrap: NSLineBreakMode, spacing: CGFloat = 0) -> NSParagraphStyle {
            let style = NSMutableParagraphStyle()
            style.setParagraphStyle(paragraph(line: line, spacing: spacing, indent: DetailMetrics.left(detail), wrap: wrap))
            style.tailIndent = -DetailMetrics.padding.right
            return style
        }
        if let title = detail.title, !title.isEmpty {
            let command = title.hasPrefix("$ ")
            let titleFont = command || detail.style == .diff ? Theme.mono : Theme.meta(.medium)
            // A long command breaks at the box's edge, as its output does, and its next lines start
            // under its first word, past the prompt, so it reads as one command above the output.
            let titleStyle = NSMutableParagraphStyle()
            titleStyle.setParagraphStyle(style(wrap: .byCharWrapping, spacing: 4))
            if command { titleStyle.headIndent += ceil(("$ " as NSString).size(withAttributes: [.font: Theme.mono]).width) }
            result.append(plain(title + "\n", font: titleFont, color: Theme.t3, line: line, paragraph: titleStyle))
        }
        var lines = detail.text.split(separator: "\n", omittingEmptySubsequences: false)
        if DetailMetrics.hiddenLines(detail) > 0 { lines = Array(lines.prefix(DetailMetrics.foldLines)) }
        // Text to read is markdown as the agents write it: set as such, smaller and quieter.
        if detail.style == .prose {
            result.append(prose(lines.joined(separator: "\n"), in: .detail(left: DetailMetrics.left(detail))))
            return result
        }
        // Lines break at the box's edge, as a terminal's do, the command's too: breaking between
        // words cut paths at their hyphens, so a name read as ending in one. A continuation
        // starts two characters in, under the command's, so it never reads as a line of its own.
        let hanging = NSMutableParagraphStyle()
        hanging.setParagraphStyle(style(wrap: .byCharWrapping))
        hanging.headIndent += ceil(("  " as NSString).size(withAttributes: [.font: Theme.mono]).width)
        let body: NSParagraphStyle = hanging
        if detail.style == .files {
            // A file a line: its name, its folder quieter, then the lines it gained and lost in
            // their colors; the line opens the file's changes on the right panel.
            let numbers = PlatformFont.monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular)
            for (index, text) in lines.enumerated() {
                let parts = text.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
                let path = parts.first ?? ""
                let start = result.length
                result.append(plain((path as NSString).lastPathComponent, font: Theme.meta(.medium), color: Theme.t1, line: line, paragraph: body))
                let folder = (path as NSString).deletingLastPathComponent
                if !folder.isEmpty { result.append(plain("  " + folder, font: Theme.meta(), color: Theme.t3, line: line, paragraph: body)) }
                if parts.count > 1, let added = Int(parts[1]), added > 0 {
                    result.append(plain("  +\(added)", font: numbers, color: Theme.addedText, line: line, paragraph: body))
                }
                if parts.count > 2, let removed = Int(parts[2]), removed > 0 {
                    result.append(plain("  −\(removed)", font: numbers, color: Theme.removedText, line: line, paragraph: body))
                }
                if parts.count > 3, !parts[3].isEmpty {
                    result.addAttribute(linkKey, value: DiffLink.make(turn: parts[3], path: path), range: NSRange(location: start, length: result.length - start))
                }
                if index < lines.count - 1 { result.append(plain("\n", font: Theme.meta(), color: Theme.t1, line: line, paragraph: body)) }
            }
            return result
        }
        for (index, text) in lines.enumerated() {
            // Output and thoughts read quieter than the answer; a change's lines are what matters.
            var color = detail.style == .diff ? Theme.t1 : Theme.t2
            var tint: PlatformColor?
            if detail.style == .diff {
                if text.hasPrefix("+") { tint = Theme.added } else if text.hasPrefix("-") { tint = Theme.removed } else if text.hasPrefix("@@") { color = Theme.t3 } else { color = Theme.t2 }
            }
            let ending = index == lines.count - 1 ? "" : "\n"
            var attributes = Self.attributes(font: font, color: color, line: line, paragraph: body)
            if let tint { attributes[tintKey] = tint }
            result.append(NSAttributedString(string: String(text) + ending, attributes: attributes))
        }
        return result
    }

    /// A file's changes for the right panel: each hunk's place quiet, the lines added and removed
    /// in their colors, the rest as it was; git's header lines left out.
    static func patch(_ patch: String) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let style = paragraph(line: Theme.metaLine + 2, wrap: .byClipping)
        for text in patch.split(separator: "\n", omittingEmptySubsequences: false) {
            let headers = ["diff --git", "index ", "--- ", "+++ ", "new file mode", "deleted file mode", "old mode", "new mode", "similarity index"]
            if headers.contains(where: { text.hasPrefix($0) }) { continue }
            let color = text.hasPrefix("@@") ? Theme.t3 : text.hasPrefix("+") ? Theme.addedText : text.hasPrefix("-") ? Theme.removedText : Theme.t2
            result.append(plain(String(text) + "\n", font: Theme.mono, color: color, line: Theme.metaLine + 2, paragraph: style))
        }
        if result.length == 0 { result.append(plain(String(localized: "没有改动"), font: Theme.meta(), color: Theme.t3, line: Theme.metaLine, paragraph: style)) }
        return result
    }

    /// A notice: what happened, then the agent's own words after it, quieter, wrapping.
    static func notice(_ notice: Notice) -> NSAttributedString {
        let style = paragraph(line: Theme.metaLine, wrap: .byWordWrapping)
        // A failure in the answers' own tone: its red mark says what it is, and the line need
        // not outshine them.
        let result = NSMutableAttributedString(attributedString: plain(notice.text, font: Theme.meta(),
                                                                       color: notice.tone == .failure ? Theme.t1 : Theme.t2,
                                                                       line: Theme.metaLine, paragraph: style))
        if let detail = notice.detail, !detail.isEmpty {
            result.append(plain("  " + detail, font: Theme.meta(), color: Theme.t3, line: Theme.metaLine, paragraph: style))
        }
        return result
    }

    /// The mark that holds room at a text's end, and the space before it.
    static let roomMark = "\u{00A0}\u{FFFC}"

    /// The text with an empty mark after its last word, the size of the translate button's
    /// picture, so its lines wrap around the button rather than the column keeping room for it.
    static func withRoomAtEnd(_ text: NSAttributedString) -> NSAttributedString {
        guard text.length > 0 else { return text }
        let result = NSMutableAttributedString(attributedString: text)
        var attributes = text.attributes(at: text.length - 1, effectiveRange: nil)
        attributes[linkKey] = nil
        attributes[codeKey] = nil
        attributes[mathSourceKey] = nil
        attributes[.attachment] = nil
        let font = attributes[.font] as? PlatformFont ?? Theme.read()
        let side = ceil(font.pointSize + 2)
        result.append(NSAttributedString(string: "\u{00A0}", attributes: attributes))
        let attachment = NSTextAttachment()
        #if os(macOS)
        attachment.image = NSImage(size: NSSize(width: side, height: side))
        #else
        attachment.image = UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { _ in }
        #endif
        attachment.bounds = CGRect(x: 0, y: (font.capHeight - side) / 2, width: side, height: side)
        let mark = NSMutableAttributedString(attachment: attachment)
        mark.addAttributes(attributes, range: NSRange(location: 0, length: mark.length))
        result.append(mark)
        return result
    }

    /// Your message, without the blank lines it may end with; lines quoted with “>” set as an
    /// answer's quotes are, beside a bar, without the mark; files mentioned with “@” as an answer
    /// writes a path. One you did not type (`relayed`) quieter, as what is not yours reads.
    static func bubble(_ text: String, relayed: Bool = false) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let lines = text.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "\n")
        for (index, line) in lines.enumerated() {
            let quoted = line.hasPrefix(">")
            let words = quoted ? String(line.dropFirst(line.hasPrefix("> ") ? 2 : 1)) : line
            let style = quoted ? paragraph(line: Theme.readLine, indent: 14) : paragraph(line: Theme.readLine)
            let color = quoted || relayed ? Theme.t2 : Theme.t1
            let part = inline(Mentions.runs(words), font: Theme.read(), color: color, line: Theme.readLine, paragraph: style)
            if index < lines.count - 1 { part.append(NSAttributedString(string: "\n", attributes: attributes(font: Theme.read(), color: color, line: Theme.readLine, paragraph: style))) }
            if quoted {
                part.addAttribute(quoteKey, value: true, range: NSRange(location: 0, length: part.length))
                // A click on the quote goes back to the words it quotes.
                if !words.trimmingCharacters(in: .whitespaces).isEmpty {
                    part.addAttribute(linkKey, value: QuoteLink.make(words), range: NSRange(location: 0, length: (words as NSString).length))
                }
            }
            result.append(part)
        }
        return result
    }
}

/// Measures text the way the transcript's text views lay it out: TextKit 1, no padding, so a
/// row's height and what it draws always agree. One instance per thread.
final class TextMeasurer {
    private let storage = NSTextStorage()
    private let layout = NSLayoutManager()
    private let container = NSTextContainer()

    init() {
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
    }

    func size(_ text: NSAttributedString, width: CGFloat) -> CGSize {
        guard text.length > 0 else { return .zero }
        container.size = CGSize(width: max(1, width), height: .greatestFiniteMagnitude)
        storage.setAttributedString(text)
        layout.ensureLayout(for: container)
        let used = layout.usedRect(for: container)
        // To the right edge: lines indented throughout, as a quote's are, start past zero.
        return CGSize(width: ceil(used.maxX), height: ceil(used.height))
    }
}

/// A row's text laid out on its own (TextKit 1: storage, layout manager, container), off the main
/// thread, for a view to take over as it is. Used by one thread at a time: the build that makes
/// it, then the view that shows it.
final class LaidOutText: @unchecked Sendable {
    let storage: NSTextStorage
    let container: NSTextContainer
    let size: CGSize

    init(_ text: NSAttributedString, width: CGFloat) {
        storage = NSTextStorage(attributedString: text)
        let layout = ChosenTextLayout()
        container = NSTextContainer(size: CGSize(width: max(1, width), height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        // The view shows it at the width it was laid out to; following the view's frame, the
        // container would be laid out again.
        container.widthTracksTextView = false
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        layout.ensureLayout(for: container)
        let used = layout.usedRect(for: container)
        size = CGSize(width: ceil(used.maxX), height: ceil(used.height))
    }
}

#if os(macOS)
/// Lays out a transcript text on the Mac: chosen words always on the system's chosen-text color,
/// which lets the glass under the transcript show through, not the opaque gray AppKit gives a
/// text that is not the window's focus. Words chosen across rows lie in several texts, only one of
/// them the focus: without this the passage came in two colors, all gray while the window was
/// behind.
final class ChosenTextLayout: NSLayoutManager {
    override func fillBackgroundRectArray(_ rectArray: UnsafePointer<NSRect>, count rectCount: Int, forCharacterRange charRange: NSRange, color: NSColor) {
        // The gray AppKit passes for a text not the focus, under either of its names.
        guard color == .unemphasizedSelectedContentBackgroundColor || color == .unemphasizedSelectedTextBackgroundColor else {
            return super.fillBackgroundRectArray(rectArray, count: rectCount, forCharacterRange: charRange, color: color)
        }
        let chosen = NSColor.selectedTextBackgroundColor
        chosen.setFill()
        super.fillBackgroundRectArray(rectArray, count: rectCount, forCharacterRange: charRange, color: chosen)
    }
}
#else
typealias ChosenTextLayout = NSLayoutManager
#endif

/// What a transcript text draws behind its letters, on the Mac and the phone alike: the fills of
/// words of code, each link's line, the tints of a change's lines, and the bars beside quotes.
enum TextDecorations {
    static func draw(_ storage: NSTextStorage, layout: NSLayoutManager, container: NSTextContainer, origin: CGPoint, width: CGFloat,
                     scale: CGFloat, in rect: CGRect) {
        guard storage.length > 0 else { return }
        let whole = NSRange(location: 0, length: storage.length)
        InlineCode.fill(storage, layout: layout, container: container, origin: origin, in: rect)
        underlineLinks(storage, layout: layout, container: container, origin: origin, scale: scale, in: rect)
        storage.enumerateAttribute(TextStyles.tintKey, in: whole) { value, range, _ in
            guard let tint = value as? PlatformColor else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            var band = CGRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { fragment, _, _, _, _ in band = band.union(fragment) }
            guard !band.isNull else { return }
            Drawing.fill(CGRect(x: 0, y: band.minY + origin.y, width: width, height: band.height).intersection(rect), radius: 0, color: tint)
        }
        storage.enumerateAttribute(TextStyles.quoteKey, in: whole) { value, range, _ in
            guard value != nil else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            var band = CGRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { fragment, _, _, _, _ in band = band.union(fragment) }
            guard !band.isNull else { return }
            let bar = CGRect(x: origin.x + 2, y: band.minY + origin.y + 3, width: 2.5, height: max(0, band.height - 6))
            guard bar.intersects(rect) else { return }
            Drawing.fill(bar, radius: 1.25, color: Theme.quoteBar)
        }
    }

    /// Each link's line, 3 under its baseline: below the strokes of Chinese characters, which reach
    /// down to where the font puts an underline, and the line is what sets a link apart.
    private static func underlineLinks(_ storage: NSTextStorage, layout: NSLayoutManager, container: NSTextContainer, origin: CGPoint,
                                       scale: CGFloat, in rect: CGRect) {
        storage.enumerateAttribute(TextStyles.linkKey, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            // A changed file's line is a link without the line: its look says what it is.
            // A quote in your message too: its bar says what it is.
            let link = (value as? URL)?.absoluteString ?? (value as? String) ?? ""
            guard value != nil, !link.hasPrefix(DiffLink.prefix), !link.hasPrefix(QuoteLink.prefix) else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            layout.enumerateLineFragments(forGlyphRange: glyphs) { line, _, _, lineGlyphs, _ in
                let part = NSIntersectionRange(lineGlyphs, glyphs)
                guard part.length > 0 else { return }
                let box = layout.boundingRect(forGlyphRange: part, in: container)
                let baseline = line.minY + layout.location(forGlyphAt: part.location).y
                let under = CGRect(x: box.minX + origin.x, y: (round((baseline + 3) * scale) / scale) + origin.y, width: box.width, height: 1)
                guard under.intersects(rect) else { return }
                Drawing.fill(under, radius: 0, color: Theme.linkLine)
            }
        }
    }
}

/// The rounded fill behind words of code inside a sentence (`TextStyles.codeKey`).
enum InlineCode {
    /// Fills each code run's box on every line it spans: as tall as its letters and a little more,
    /// centered where the line's glyphs sit, kept inside the text's width.
    static func fill(_ storage: NSTextStorage, layout: NSLayoutManager, container: NSTextContainer, origin: CGPoint, in rect: CGRect) {
        let whole = NSRange(location: 0, length: storage.length)
        let padding = TextStyles.codePadding
        storage.enumerateAttribute(TextStyles.codeKey, in: whole) { value, range, _ in
            guard value != nil, let font = storage.attribute(.font, at: range.location, effectiveRange: nil) as? PlatformFont else { return }
            let height = ceil(font.ascender - font.descender) + 3
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            // Line by line, around the glyphs themselves: a run that wraps starts its next line
            // where that line's text starts, not at the line's edge (a list's numbers stand there).
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, _, _, lineGlyphs, _ in
                let part = NSIntersectionRange(lineGlyphs, glyphs)
                guard part.length > 0 else { return }
                let line = layout.boundingRect(forGlyphRange: part, in: container)
                // The last character's kerning, room for what comes after, is part of the glyphs'
                // box: the fill stops `padding` past the letters whatever that room is.
                let kern = (storage.attribute(.kern, at: NSMaxRange(range) - 1, effectiveRange: nil) as? CGFloat) ?? 0
                let trailing = NSMaxRange(part) == NSMaxRange(glyphs) ? kern : 0
                let left = max(line.minX - padding, 0)
                let right = min(line.maxX + padding - trailing, container.size.width)
                let box = CGRect(x: left, y: line.midY - height / 2, width: right - left, height: height).offsetBy(dx: origin.x, dy: origin.y)
                guard box.intersects(rect) else { return }
                Drawing.fill(box, radius: 4, color: Theme.inlineCode)
            }
        }
    }
}

/// Draws text with TextKit, inline code fills included, where no text view is wanted: the cells
/// of a table. Main thread only.
@MainActor
final class TextDrawer {
    static let shared = TextDrawer()
    private let storage = NSTextStorage()
    private let layout = NSLayoutManager()
    private let container = NSTextContainer()

    private init() {
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
    }

    private func lay(_ text: NSAttributedString, in rect: CGRect) {
        container.size = CGSize(width: max(1, rect.width), height: .greatestFiniteMagnitude)
        storage.setAttributedString(text)
    }

    /// The place between two characters of `text` laid out in `rect` nearest a point.
    func index(at point: CGPoint, in text: NSAttributedString, rect: CGRect) -> Int {
        guard text.length > 0 else { return 0 }
        lay(text, in: rect)
        var past: CGFloat = 0
        let character = layout.characterIndex(for: CGPoint(x: point.x - rect.minX, y: max(0, point.y - rect.minY)), in: container,
                                              fractionOfDistanceBetweenInsertionPoints: &past)
        let whole = (text.string as NSString).rangeOfComposedCharacterSequence(at: min(character, text.length - 1))
        return past > 0.5 ? NSMaxRange(whole) : whole.location
    }

    /// Where words of `text` laid out in `rect` are marked as chosen, a rectangle a line.
    func marks(of range: NSRange, in text: NSAttributedString, rect: CGRect) -> [CGRect] {
        guard range.length > 0 else { return [] }
        lay(text, in: rect)
        var found: [CGRect] = []
        let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        layout.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: glyphs, in: container) { box, _ in
            found.append(box.offsetBy(dx: rect.minX, dy: rect.minY))
        }
        return found
    }

    /// The caret before a character of `text` laid out in `rect`.
    func caret(at index: Int, in text: NSAttributedString, rect: CGRect) -> CGRect {
        guard text.length > 0 else { return CGRect(x: rect.minX, y: rect.minY, width: 0, height: Theme.tableLine) }
        lay(text, in: rect)
        let after = index >= text.length
        let glyph = layout.glyphIndexForCharacter(at: after ? text.length - 1 : index)
        let line = layout.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
        let x = after ? layout.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container).maxX : line.minX + layout.location(forGlyphAt: glyph).x
        return CGRect(x: rect.minX + x, y: rect.minY + line.minY, width: 0, height: line.height)
    }

    /// As the answers' text is drawn: words of code on their fills, a link in the text's color
    /// with its quiet line; not in the system's blue, which a bare layout manager gives `.link`.
    func draw(_ text: NSAttributedString, in rect: CGRect, scale: CGFloat) {
        guard text.length > 0 else { return }
        lay(text, in: rect)
        let glyphs = layout.glyphRange(for: container)
        TextDecorations.draw(storage, layout: layout, container: container, origin: rect.origin, width: rect.width, scale: scale,
                             in: rect.insetBy(dx: -8, dy: -8))
        storage.removeAttribute(.link, range: NSRange(location: 0, length: storage.length))
        layout.drawGlyphs(forGlyphRange: glyphs, at: rect.origin)
    }

    /// Where the links of `text` laid out in `rect` are, a rectangle for each line of each, with
    /// their words.
    func links(in text: NSAttributedString, rect: CGRect) -> [TextLink] {
        // Most text has no link: laying it out to find none was nearly all a table's layout while
        // scrolling a long conversation on the phone (2026-12-04).
        var linked = false
        text.enumerateAttribute(TextStyles.linkKey, in: NSRange(location: 0, length: text.length)) { value, _, stop in
            if value != nil { linked = true; stop.pointee = true }
        }
        guard linked else { return [] }
        lay(text, in: rect)
        var found: [TextLink] = []
        storage.enumerateAttribute(TextStyles.linkKey, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard let link = (value as? URL)?.absoluteString ?? (value as? String), !link.isEmpty else { return }
            let words = (storage.string as NSString).substring(with: range)
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            layout.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0), in: container) { box, _ in
                found.append(TextLink(frame: box.offsetBy(dx: rect.minX, dy: rect.minY).insetBy(dx: -2, dy: -3), link: link, words: words))
            }
        }
        return found
    }
}

/// A link where it was drawn: its place, where it goes, and what it says.
struct TextLink {
    var frame: CGRect
    var link: String
    var words: String
}
