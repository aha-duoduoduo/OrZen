#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// A Markdown file set as one text, its blocks in the app's own type as answers are: pictures in
/// their lines, code on a box of its own, tables as the platform has them: in the text on the Mac, on
/// the phone in a place kept for a view that scrolls sideways. Set on any thread.
struct DocumentText: @unchecked Sendable {
    var text: NSAttributedString
    /// Where each heading's address goes.
    var anchors: [String: Int]

    nonisolated static func set(_ markdown: String) -> DocumentText {
        let result = NSMutableAttributedString()
        var anchors: [String: Int] = [:]
        var seen: [String: Int] = [:]
        var earlier: MarkdownBlock?
        for entry in MarkdownDocument.parse(markdown) {
            let block = entry.block
            let string = NSMutableAttributedString(attributedString: Self.block(block))
            guard string.length > 0 || block == .rule else { continue }
            if case .heading = block {
                let slug = MarkdownDocument.slug(string.string)
                anchors[seen[slug].map { "\(slug)-\($0)" } ?? slug] = result.length + (earlier == nil ? 0 : 1)
                seen[slug, default: 0] += 1
            }
            if let earlier { result.append(gap(before: block, after: earlier)) }
            earlier = block
            place(string, entry.alignment)
            // Each block ends its own last line, so a box around it holds no more than it.
            if string.string.last != "\n" {
                var attributes = string.length > 0 ? string.attributes(at: string.length - 1, effectiveRange: nil) : [:]
                attributes[TextStyles.linkKey] = nil
                attributes[TextStyles.imageKey] = nil
                attributes[TextStyles.codeKey] = nil
                attributes[TextStyles.mathSourceKey] = nil
                attributes[.attachment] = nil
                string.append(NSAttributedString(string: "\n", attributes: attributes))
            }
            result.append(string)
        }
        pictures(in: result)
        return DocumentText(text: result, anchors: anchors)
    }

    /// What is drawn behind a block's lines (`DocumentView`).
    enum Box {
        case code(indent: CGFloat)
        case rule
    }
    nonisolated static let boxKey = NSAttributedString.Key("OrZenDocumentBox")
    /// How far a code block's box reaches past its lines.
    nonisolated static let boxPadding = CGSize(width: 12, height: 10)

    /// As answers keep their blocks apart; a heading has more room above, and a code block's box
    /// reaches into the room on both sides.
    private nonisolated static func gap(before block: MarkdownBlock, after earlier: MarkdownBlock?) -> NSAttributedString {
        var height = Theme.readLine / 2
        if case .heading(let level, _) = block { height = level <= 2 ? Theme.readLine : Theme.readLine * 0.75 }
        if case .code = block { height += boxPadding.height }
        if case .code? = earlier { height += boxPadding.height }
        return TextStyles.plain("\n", font: .systemFont(ofSize: 2), color: Theme.t1, line: height, paragraph: TextStyles.paragraph(line: height))
    }

    private nonisolated static func block(_ block: MarkdownBlock) -> NSAttributedString {
        switch block {
        case .code(let language, let text, let depth):
            let string = NSMutableAttributedString(attributedString: TextStyles.code(text + "\n", language: language))
            let whole = NSRange(location: 0, length: string.length)
            let indent = TextStyles.listIndent(depth)
            string.addAttribute(.paragraphStyle, value: TextStyles.paragraph(line: Theme.codeLine, indent: indent + boxPadding.width, tail: boxPadding.width), range: whole)
            string.addAttribute(boxKey, value: Box.code(indent: indent), range: whole)
            return string
        case .table(let alignments, let header, let rows, _):
            return table(alignments, header: header, rows: rows)
        case .math(let latex, let raw, let depth):
            let style = NSMutableParagraphStyle()
            style.setParagraphStyle(TextStyles.paragraph(line: Theme.readLine, indent: TextStyles.listIndent(depth)))
            style.maximumLineHeight = 0
            style.alignment = .center
            if let attachment = MathRenderer.displayAttachment(latex, fontSize: MathRenderer.displayFontSize(), color: Theme.t1) {
                let piece = NSMutableAttributedString(attachment: attachment)
                piece.addAttributes([.font: Theme.read(), .foregroundColor: Theme.t1, .paragraphStyle: style, TextStyles.mathSourceKey: raw],
                                    range: NSRange(location: 0, length: piece.length))
                return piece
            }
            return TextStyles.plain(raw, font: Theme.read(), color: Theme.t1, line: Theme.readLine,
                                    paragraph: TextStyles.paragraph(line: Theme.readLine, indent: TextStyles.listIndent(depth)))
        case .rule:
            let rule = NSMutableAttributedString(attributedString: TextStyles.plain("\n", font: Theme.read(), color: Theme.t1, line: Theme.readLine))
            rule.addAttribute(boxKey, value: Box.rule, range: NSRange(location: 0, length: 1))
            return rule
        default:
            return TextStyles.block(block, in: .read)
        }
    }

    #if os(macOS)
    private nonisolated static func table(_ alignments: [TableAlignment], header: [[InlineRun]], rows: [[[InlineRun]]]) -> NSAttributedString {
        let result = NSMutableAttributedString()
        let columns = ([header] + rows).map(\.count).max() ?? 0
        guard columns > 0 else { return result }
        let table = NSTextTable()
        table.numberOfColumns = columns
        table.collapsesBorders = true
        table.hidesEmptyCells = false
        // Just inside the page: at its full width the right edge is cut off.
        table.setContentWidth(99.5, type: .percentageValueType)
        #if os(macOS)
        let lineHeight = Theme.tableLine
        #else
        let lineHeight: CGFloat = 20
        #endif
        for (rowIndex, row) in (header.isEmpty ? rows : [header] + rows).enumerated() {
            let isHeader = !header.isEmpty && rowIndex == 0
            for column in 0..<columns {
                let cell = NSTextTableBlock(table: table, startingRow: rowIndex, rowSpan: 1, startingColumn: column, columnSpan: 1)
                cell.setWidth(1, type: .absoluteValueType, for: .border)
                cell.setBorderColor(Theme.line)
                cell.setWidth(5, type: .absoluteValueType, for: .padding, edge: .minY)
                cell.setWidth(5, type: .absoluteValueType, for: .padding, edge: .maxY)
                cell.setWidth(10, type: .absoluteValueType, for: .padding, edge: .minX)
                cell.setWidth(10, type: .absoluteValueType, for: .padding, edge: .maxX)
                let style = NSMutableParagraphStyle()
                style.setParagraphStyle(TextStyles.paragraph(line: lineHeight))
                style.textBlocks = [cell]
                style.alignment = column < alignments.count ? textAlignment(alignments[column]) : .natural
                var runs = column < row.count ? row[column] : []
                if isHeader { runs = runs.map { var run = $0; run.bold = true; return run } }
                let string = TextStyles.inline(runs, font: Theme.read(), color: Theme.t1, line: lineHeight, paragraph: style)
                string.append(TextStyles.plain("\n", font: Theme.read(), color: Theme.t1, line: lineHeight, paragraph: style))
                result.append(string)
            }
        }
        return result
    }
    #else
    /// The phone's text has no tables: a line as tall as the table, for the view that shows it.
    private nonisolated static func table(_ alignments: [TableAlignment], header: [[InlineRun]], rows: [[[InlineRun]]]) -> NSAttributedString {
        func words(_ cells: [[InlineRun]]) -> [[InlineRun]] {
            cells.map { $0.map { run in
                guard let image = run.image else { return run }
                var words = InlineRun(image.alt.isEmpty ? (image.source as NSString).lastPathComponent : image.alt)
                words.link = run.link
                return words
            } }
        }
        let space = TableSpace(alignments: alignments, header: words(header), rows: rows.map(words))
        let style = NSMutableParagraphStyle()
        style.setParagraphStyle(TextStyles.paragraph(line: Theme.readLine))
        style.maximumLineHeight = 0
        return NSAttributedString(attachment: space, attributes: [.paragraphStyle: style])
    }
    #endif

    private nonisolated static func textAlignment(_ alignment: TableAlignment) -> NSTextAlignment {
        switch alignment {
        case .leading: .natural
        case .center: .center
        case .trailing: .right
        }
    }

    /// Sets a block to the side the HTML around it asks for.
    private nonisolated static func place(_ string: NSMutableAttributedString, _ alignment: TableAlignment) {
        guard alignment != .leading else { return }
        let whole = NSRange(location: 0, length: string.length)
        string.enumerateAttribute(.paragraphStyle, in: whole) { value, range, _ in
            guard let style = (value as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle else { return }
            style.alignment = textAlignment(alignment)
            string.addAttribute(.paragraphStyle, value: style, range: range)
        }
    }

    /// Each picture's mark becomes its attachment, in a line as tall as the picture needs.
    private nonisolated static func pictures(in text: NSMutableAttributedString) {
        let whole = NSRange(location: 0, length: text.length)
        text.enumerateAttribute(TextStyles.imageKey, in: whole) { value, found, _ in
            guard let image = value as? InlineImage else { return }
            // The same picture twice in a row reads as one run: each mark gets its own attachment.
            for location in found.location..<NSMaxRange(found) {
                let range = NSRange(location: location, length: 1)
                #if os(macOS)
                let attachment = NSTextAttachment()
                attachment.attachmentCell = PictureCell(DocumentPicture(image))
                text.addAttribute(.cursor, value: NSCursor.pointingHand, range: range)
                #else
                let attachment = PictureAttachment(DocumentPicture(image))
                #endif
                text.addAttribute(.attachment, value: attachment, range: range)
                text.addAttribute(.baselineOffset, value: 0, range: range)
            }
            let range = found
            let line = (text.string as NSString).paragraphRange(for: range)
            text.enumerateAttribute(.paragraphStyle, in: line) { style, part, _ in
                guard let style = (style as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle else { return }
                style.maximumLineHeight = 0
                text.addAttribute(.paragraphStyle, value: style, range: part)
            }
        }
    }

    /// The boxes under code blocks and the lines of rules, where the text lies now.
    static func drawBoxes(_ storage: NSTextStorage, layout: NSLayoutManager, container: NSTextContainer, origin: CGPoint, in rect: CGRect) {
        storage.enumerateAttribute(boxKey, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard let box = value as? Box else { return }
            let lines = layout.boundingRect(forGlyphRange: layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil), in: container).offsetBy(dx: origin.x, dy: origin.y)
            guard lines.insetBy(dx: 0, dy: -boxPadding.height).intersects(rect) else { return }
            switch box {
            case .code(let indent):
                Drawing.fill(CGRect(x: origin.x + indent, y: lines.minY - boxPadding.height, width: container.size.width - indent, height: lines.height + boxPadding.height * 2), radius: 8, color: Theme.code)
            case .rule:
                Drawing.fill(CGRect(x: origin.x, y: lines.midY.rounded(), width: container.size.width, height: 1), radius: 0, color: Theme.line)
            }
        }
    }

    /// A link or a picture's source as a document writes it, from the file's folder; nil where
    /// there is no folder to start from.
    nonisolated static func resolved(_ written: String, folder: String?) -> String? {
        if MediaItem.isWeb(written) || written.hasPrefix("data:") || written.hasPrefix("mailto:") { return written }
        let path = written.removingPercentEncoding ?? written
        if path.hasPrefix("/") || path.hasPrefix("~/") { return path }
        guard let folder else { return nil }
        return ((folder as NSString).appendingPathComponent(path) as NSString).standardizingPath
    }

    /// A heading's address from a link within the file.
    nonisolated static func anchor(_ link: String) -> String? {
        guard link.hasPrefix("#") else { return nil }
        return link.dropFirst().removingPercentEncoding?.lowercased() ?? String(link.dropFirst())
    }

    /// Each picture in the text, with where it stands.
    static func pictures(in storage: NSTextStorage) -> [(picture: DocumentPicture, at: Int)] {
        var found: [(DocumentPicture, Int)] = []
        storage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            #if os(macOS)
            let picture = ((value as? NSTextAttachment)?.attachmentCell as? PictureCell)?.picture
            #else
            let picture = (value as? PictureAttachment)?.picture
            #endif
            if let picture { found.append((picture, range.location)) }
        }
        return found
    }

    /// Asks for each picture from where its file is; `arrived` says which came in, to lay out again.
    @MainActor
    static func loadPictures(in storage: NSTextStorage, folder: String?, context: MediaContext, scope: String, arrived: @escaping @MainActor (Int) -> Void) {
        for (picture, at) in pictures(in: storage) {
            guard let source = resolved(picture.image.source, folder: folder) else {
                picture.failed = true
                continue
            }
            let item = MediaItem(MediaRef(source: source, alt: picture.image.alt, kind: .image), scope: scope)
            picture.item = item
            ImageStore.shared.request(item.id, fetch: context.bytes(item)) { [weak picture] in
                guard let picture else { return }
                picture.shown = ImageStore.shared.image(item.id)
                picture.failed = picture.shown == nil
                arrived(at)
            }
        }
    }

    /// The pictures to look at from `opened`, in the viewer: not badges, not those that are links.
    static func gallery(in storage: NSTextStorage, opening opened: MediaItem) -> MediaGallery? {
        var seen = Set<String>()
        let items = pictures(in: storage).compactMap { picture, at -> MediaItem? in
            guard let item = picture.item, let shown = picture.shown, storage.attribute(TextStyles.linkKey, at: at, effectiveRange: nil) == nil,
                  shown.size.height >= Theme.readLine || item.id == opened.id, seen.insert(item.id).inserted else { return nil }
            return item
        }
        return items.firstIndex { $0.id == opened.id }.map { MediaGallery(items: items, start: $0) }
    }
}

/// A picture in a document's line: as wide as written or as it is, no wider than the page, shown once
/// it has arrived; what it was to show, in words, when it cannot be had. Made with the document's
/// text, off the main thread; from then on read and changed on the main thread only.
final class DocumentPicture: @unchecked Sendable {
    let image: InlineImage
    var item: MediaItem?
    var shown: PlatformImage?
    var failed = false

    init(_ image: InlineImage) { self.image = image }

    var words: NSAttributedString {
        let name = image.alt.isEmpty ? (image.source as NSString).lastPathComponent : image.alt
        return NSAttributedString(string: name, attributes: [.font: Theme.meta(), .foregroundColor: Theme.t3])
    }

    /// Small enough to be a badge, it sits in the middle of its line and rounds less.
    var corner: CGFloat { (shown?.size.height ?? 0) < Theme.readLine ? 3 : 8 }

    func frame(room: CGFloat) -> CGRect {
        if failed {
            let size = words.size()
            return CGRect(x: 0, y: -2, width: min(ceil(size.width), room), height: ceil(size.height))
        }
        guard let shown, shown.size.width > 0 else { return CGRect(x: 0, y: 0, width: 1, height: 1) }
        let width = min(image.width ?? shown.size.width, max(1, room))
        let height = (width * shown.size.height / shown.size.width).rounded()
        return CGRect(x: 0, y: height < Theme.readLine ? -(height - 10) / 2 : 0, width: width.rounded(), height: height)
    }
}
