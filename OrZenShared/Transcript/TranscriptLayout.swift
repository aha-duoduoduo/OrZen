#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// Everything a transcript build needs, copied so it can run off the main thread.
struct LayoutInput: Sendable {
    var items: [Item]
    var turns: [String: Turn]
    var cwd: String
    var defaultAgent: String
    var agents: [AgentInfo]
    var toggled: Set<String>
    var openedSteps: Set<String>
    /// Every line of steps open (`-OrZenExpandSteps`).
    var opensAll = false
    var openedBlocks: Set<String>
    var width: CGFloat
    var fontScale: CGFloat = Theme.fontScale
    /// The machine and conversation, for the keys of the images the rows show.
    var imageScope: String
    /// The task waiting to send the last turn on by itself.
    var resume: HostTask?
    /// Other conversations that sent messages here, with the names to show them by.
    var senders: [String: String] = [:]
    /// The conversations lines of extensions open, as they are called now.
    var names: [String: String] = [:]
    /// Translations into Chinese, those shown so and those on their way; `canTranslate` when a
    /// machine has the translation plugin.
    var translations: [String: String] = [:]
    var showingTranslation: Set<String> = []
    var translating: Set<String> = []
    var canTranslate = false
    var branching: Set<String> = []
    var forkedFrom: ForkOrigin?
    /// A team's coordinator: its exchanges with other conversations fold into their lines.
    var foldsExchanges = false
    /// Messages waiting for the running turn, at the foot (`TranscriptBuilder.showsQueued`).
    var showsQueued = false
    var queueHeld = false
    /// The conversation's revision the input was copied at: a build shows the changes up to it.
    var revision = 0
    /// What it shows came by a catch-up, or out of sight: shown at once, nothing moving in.
    var quiet = false
}

/// A row's text and its measured size, kept between builds while the row's content is unchanged.
/// A row likely to be shown soon also carries its text laid out, for the view that shows it to
/// take over (`take()`, on the main thread), so the text is laid out once, off the main thread.
final class MeasuredText: @unchecked Sendable {
    let content: RowContent
    let text: NSAttributedString
    let size: CGSize
    /// What the text was laid out to: a view shows it at this width.
    let width: CGFloat
    /// It ends with room for a translate button after its last word.
    let roomAtEnd: Bool
    private var laidOut: LaidOutText?

    init(content: RowContent, text: NSAttributedString, width: CGFloat, measurer: TextMeasurer, layOut: Bool, roomAtEnd: Bool = false) {
        self.content = content; self.text = text; self.width = width; self.roomAtEnd = roomAtEnd
        if layOut, text.length > 0 {
            let laidOut = LaidOutText(text, width: width)
            self.laidOut = laidOut
            size = laidOut.size
        } else {
            size = measurer.size(text, width: width)
        }
    }

    /// Measured for this row as it is now.
    func shows(_ row: TranscriptRow) -> Bool { content == row.content && roomAtEnd == (row.translate != nil) }

    /// The laid-out text, once: a view that takes it keeps it while it shows the row.
    func take() -> LaidOutText? {
        defer { laidOut = nil }
        return laidOut
    }
}

/// A table's height, kept between builds while the row's content is unchanged, as `MeasuredText`
/// is: measuring every cell of every table again took three quarters of each build of a 500-turn
/// conversation with a table in every other answer (about 200 ms a build, 2026-12-04).
struct MeasuredTable: Sendable {
    let content: RowContent
    let height: CGFloat
}

/// What a build hands back: the rows and every height it could work out, plus the caches for the
/// next build. Request cards are measured on the main thread, since SwiftUI lays them out.
struct PreparedLayout: @unchecked Sendable {
    var rows: [TranscriptRow]
    /// Each row's index, by id, worked out here: on the main thread it took 1 ms of each build of a
    /// 500-turn conversation (2026-12-04).
    var rowIndexes: [String: Int] = [:]
    var heights: [String: CGFloat]
    var texts: [String: MeasuredText]
    var tables: [String: MeasuredTable] = [:]
    var markdown: [String: (text: String, blocks: [MarkdownBlock])]
    var width: CGFloat
    var fontScale: CGFloat = Theme.fontScale
    var revision: Int
    var quiet = false
}

/// Builds rows and measures them. Pure: the same input gives the same layout, on any thread.
enum TranscriptLayout {
    /// At the input's text size, which may be ahead of the one drawn (`FontScale`).
    static func prepare(_ input: LayoutInput, texts: [String: MeasuredText], markdown: [String: (text: String, blocks: [MarkdownBlock])],
                        tables: [String: MeasuredTable] = [:]) -> PreparedLayout {
        LayoutScale.$building.withValue(input.fontScale) { build(input, texts: texts, markdown: markdown, tables: tables) }
    }

    private static func build(_ input: LayoutInput, texts: [String: MeasuredText], markdown: [String: (text: String, blocks: [MarkdownBlock])],
                              tables: [String: MeasuredTable]) -> PreparedLayout {
        var markdown = markdown
        var kept: [String: (text: String, blocks: [MarkdownBlock])] = [:]
        let agents = Dictionary(input.agents.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var builder = TranscriptBuilder(
            cwd: input.cwd,
            agentName: { agents[$0]?.name ?? $0 },
            modelName: { model, agent in agents[agent]?.modelName(model) ?? model },
            toggled: input.toggled,
            openedSteps: input.openedSteps,
            markdown: { item in
                if let cached = markdown[item.id], cached.text == item.text {
                    kept[item.id] = cached
                    return cached.blocks
                }
                let blocks = MarkdownBlocks.parse(item.text)
                markdown[item.id] = (item.text, blocks)
                kept[item.id] = (item.text, blocks)
                return blocks
            }
        )
        builder.opensAll = input.opensAll
        builder.senders = input.senders
        builder.names = input.names
        builder.translations = input.translations
        builder.showingTranslation = input.showingTranslation
        builder.translating = input.translating
        builder.branching = input.branching
        builder.forkedFrom = input.forkedFrom
        builder.foldsExchanges = input.foldsExchanges
        builder.showsQueued = input.showsQueued
        builder.queueHeld = input.queueHeld
        let rows = builder.rows(items: input.items, turns: input.turns, defaultAgent: input.defaultAgent, resume: input.resume).map { row in
            var row = row
            switch row.content {
            // A step's output opened in full is part of what the row shows, so it is in the content.
            case .detail(var detail):
                if input.openedBlocks.contains(row.id) { detail.full = true }
                // Without the plugin on any machine, nothing offers to translate.
                if !input.canTranslate { detail.translatable = nil }
                row.content = .detail(detail)
            case .actions(var actions) where !input.canTranslate:
                actions.translatable = false
                row.content = .actions(actions)
            default: break
            }
            if !input.canTranslate { row.translate = nil }
            return row
        }
        let measurer = TextMeasurer()
        var heights: [String: CGFloat] = [:]
        var measured: [String: MeasuredText] = [:]
        var measuredTables: [String: MeasuredTable] = [:]
        // From the foot up: the newest rows, and those just above what is already there when
        // history arrives, are the next to be shown.
        var toLayOut = laidOutRows
        for row in rows.reversed() {
            // What the row showed by its path, now that the Host has a copy.
            if case .block(.media(let refs)) = row.content {
                for ref in refs where ref.attachment != nil {
                    var plain = ref
                    plain.attachment = nil
                    let earlier = MediaItem.key(plain, scope: input.imageScope), later = MediaItem.key(ref, scope: input.imageScope)
                    ImageStore.shared.inherit(later, from: earlier)
                    ImageStore.shared.inherit("poster|" + later, from: "poster|" + earlier)
                }
            }
            let cached = texts[row.id]
            let text = Self.text(for: row, width: input.width, cached: cached, measurer: measurer, layOut: toLayOut > 0)
            if let text, text !== cached { toLayOut -= 1 }
            if let text { measured[row.id] = text }
            let height: CGFloat
            if case .block(.table) = row.content {
                if let table = tables[row.id], table.content == row.content {
                    height = table.height
                } else {
                    height = contentHeight(row, width: input.width, text: nil, opened: input.openedBlocks, scope: input.imageScope, measurer: measurer)
                }
                measuredTables[row.id] = MeasuredTable(content: row.content, height: height)
            } else {
                height = contentHeight(row, width: input.width, text: text, opened: input.openedBlocks, scope: input.imageScope, measurer: measurer)
            }
            heights[row.id] = Theme.gap(row.gap) + height
        }
        return PreparedLayout(rows: rows, rowIndexes: Dictionary(rows.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first }),
                              heights: heights, texts: measured, tables: measuredTables, markdown: kept, width: input.width, fontScale: input.fontScale,
                              revision: input.revision, quiet: input.quiet)
    }

    /// How many new or changed rows a build lays out for their views to take over: more than a
    /// screen of the shortest rows, while what is laid out and never shown stays small (about
    /// 10 KB a paragraph).
    static let laidOutRows = 96

    /// What the conversation's search looks through: the text of messages, answers and code.
    static func searchText(_ content: RowContent) -> String? {
        func plain(_ runs: [InlineRun]) -> String { runs.map(\.text).joined() }
        switch content {
        case .user(let message): return message.text
        case .block(.paragraph(let runs)), .block(.heading(_, let runs)), .block(.quote(let runs)): return plain(runs)
        case .block(.list(let entries)): return entries.map { $0.paragraphs.map(plain).joined(separator: "\n") }.joined(separator: "\n")
        case .block(.code(_, let text, _)): return text
        case .block(.math(_, let raw, _)): return raw
        default: return nil
        }
    }

    /// A long code block, or a long message of yours (measured: `text`), shows its first lines
    /// until it is opened. One you did not type is shown whole or not at all, by its line.
    static func isFolded(_ row: TranscriptRow, opened: Set<String>, text: MeasuredText? = nil) -> Bool {
        guard !opened.contains(row.id) else { return false }
        switch row.content {
        case .block(.code(_, let code, _)): return lineCount(code) > Theme.codeFoldLines
        case .user(let message) where message.relayed: return false
        case .user: return BubbleMetrics.folds(text?.size.height ?? 0)
        default: return false
        }
    }

    static func lineCount(_ text: String) -> Int { text.reduce(1) { $1 == "\n" ? $0 + 1 : $0 } }

    /// The attributed text of a bubble or a text block, reusing the last build's while unchanged;
    /// `layOut` keeps it laid out for its view (not a notice's, which its own cell draws).
    static func text(for row: TranscriptRow, width: CGFloat, cached: MeasuredText?, measurer: TextMeasurer, layOut: Bool = false) -> MeasuredText? {
        if let cached, cached.shows(row) { return cached }
        switch row.content {
        case .user(let message) where message.relayed:
            // Room after its last word for the mark that folds it.
            let bubble = TextStyles.bubble(message.text, relayed: true)
            let text = message.text.isEmpty ? NSAttributedString() : message.foldMark ? TextStyles.withRoomAtEnd(bubble) : bubble
            return MeasuredText(content: row.content, text: text, width: RelayMetrics.textWidth(column: width), measurer: measurer, layOut: layOut)
        case .user(let message):
            let maxWidth = width * Theme.bubbleMaxShare - Theme.bubblePadding.left - Theme.bubblePadding.right
            let string = TextStyles.bubble(message.text)
            return MeasuredText(content: row.content, text: string, width: BubbleMetrics.balancedWidth(string, maxWidth: maxWidth, measurer: measurer),
                                measurer: measurer, layOut: layOut)
        case .detail(let detail) where detail.style == .image || detail.style == .audio:
            return nil
        case .detail(let detail):
            return MeasuredText(content: row.content, text: TextStyles.detail(detail), width: DetailMetrics.textWidth(detail, column: width),
                                measurer: measurer, layOut: layOut)
        case .notice(let notice):
            return MeasuredText(content: row.content, text: TextStyles.notice(notice), width: NoticeMetrics.textWidth(notice, column: width),
                                measurer: measurer, layOut: false)
        case .block(.code), .block(.table), .block(.rule), .block(.media):
            return nil
        case .block(.math(let latex, let raw, let depth)):
            // Valid display formulas render in `MathCell`; broken LaTeX falls back to raw prose text.
            guard MathRenderer.displayHeight(latex) == nil else { return nil }
            let fallback = TextStyles.plain(raw, font: Theme.read(), color: Theme.t1, line: Theme.readLine,
                                            paragraph: TextStyles.paragraph(line: Theme.readLine, indent: TextStyles.listIndent(depth)))
            return MeasuredText(content: row.content, text: fallback, width: width, measurer: measurer, layOut: layOut)
        case .block(let block):
            // Room for a translate button after its last word, as wide as the button's mark.
            let text = row.translate == nil ? TextStyles.block(block) : TextStyles.withRoomAtEnd(TextStyles.block(block))
            return MeasuredText(content: row.content, text: text, width: width, measurer: measurer, layOut: layOut, roomAtEnd: row.translate != nil)
        default:
            return nil
        }
    }

    /// The row's height without its gap.
    static func contentHeight(_ row: TranscriptRow, width: CGFloat, text: MeasuredText?, opened: Set<String>, scope: String,
                              measurer: TextMeasurer) -> CGFloat {
        switch row.content {
        case .user(let message) where message.relayed:
            let box = message.text.isEmpty ? 0 : RelayMetrics.height(text: text?.size.height ?? 0)
            let files = AttachmentMetrics.layout(message.attachments, width: width).height
            return box + files + (box > 0 && files > 0 ? AttachmentMetrics.gap : 0)
        case .user(let message):
            let full = text?.size.height ?? 0
            let shown = isFolded(row, opened: opened, text: text) ? BubbleMetrics.shown + BubbleMetrics.footer : full
            let bubble = message.text.isEmpty ? 0 : shown + Theme.bubblePadding.top + Theme.bubblePadding.bottom
            let files = AttachmentMetrics.layout(message.attachments, width: width * Theme.bubbleMaxShare).height
            return bubble + files + (bubble > 0 && files > 0 ? AttachmentMetrics.gap : 0)
        case .block(.media(let refs)):
            return MediaMetrics.layout(refs, column: width, scope: scope).height
        case .header, .step, .summary, .reverted, .fork:
            return Theme.metaLine
        case .actions:
            return Theme.actionsHeight
        case .notice(let notice):
            return min(NoticeMetrics.maxLines * Theme.metaLine, max(Theme.metaLine, text?.size.height ?? Theme.metaLine))
                + (notice.retry || notice.resume != nil ? NoticeMetrics.buttonRoom * 2 : 0)
        case .detail(let detail) where detail.style == .image:
            let size = ImageStore.shared.size(MediaItem.key(detail, scope: scope))
            return ImageMetrics.size(size, column: DetailMetrics.textWidth(detail, column: width), maxHeight: ImageMetrics.stepHeight).height
        case .detail(let detail) where detail.style == .audio:
            return MediaMetrics.soundHeight
        case .detail(let detail):
            return DetailMetrics.height(text: text?.size.height ?? 0, folded: DetailMetrics.hiddenLines(detail) > 0)
                + (detail.translatable != nil ? DetailMetrics.translateRow : 0)
        case .block(.code(let language, let code, _)):
            let folded = isFolded(row, opened: opened)
            return CodeMetrics.height(lines: folded ? Theme.codeFoldLines : lineCount(code), folded: folded, language: language)
        case .block(.table(let alignments, let header, let body, let depth)):
            return TableLayout.make(alignments: alignments, header: header, rows: body, width: width - TextStyles.listIndent(depth),
                                    measurer: measurer).height
        case .block(.math(let latex, _, _)):
            return MathRenderer.displayHeight(latex) ?? text?.size.height ?? Theme.readLine
        case .block(.rule):
            return 13
        case .block:
            return text?.size.height ?? 0
        }
    }
}

/// Files sent with a message, above its bubble: pictures and videos as square tiles, other files as chips
/// naming them, in rows that end at the column's right edge.
enum AttachmentMetrics {
    static let tile: CGFloat = 88
    #if os(macOS)
    static var chip: CGFloat { max(44, Theme.metaLine + ceil(Theme.capSize * 1.45) + 10) }
    #else
    static let chip: CGFloat = 44
    #endif
    static let gap: CGFloat = 6

    static func chipWidth(_ attachment: AttachmentRef) -> CGFloat {
        let name = NSAttributedString(string: attachment.name, attributes: [.font: Theme.meta(.medium)]).size().width
        return min(240, max(128, ceil(name) + 12 + 20 + 10 + 12))
    }

    /// Each attachment's frame from the right edge of `width`, and the rows' height.
    static func layout(_ attachments: [AttachmentRef], width: CGFloat) -> (frames: [CGRect], height: CGFloat) {
        guard !attachments.isEmpty else { return ([], 0) }
        var rows: [[(Int, CGSize)]] = [[]]
        var used: CGFloat = 0
        for (index, attachment) in attachments.enumerated() {
            let visual = attachment.isImage || MediaKind.of(attachment) == .video
            let size = visual ? CGSize(width: tile, height: tile) : CGSize(width: chipWidth(attachment), height: chip)
            if !rows[rows.count - 1].isEmpty, used + gap + size.width > width {
                rows.append([])
                used = 0
            }
            used += (rows[rows.count - 1].isEmpty ? 0 : gap) + size.width
            rows[rows.count - 1].append((index, size))
        }
        var frames = Array(repeating: CGRect.zero, count: attachments.count)
        var y: CGFloat = 0
        for row in rows {
            let height = row.map(\.1.height).max() ?? 0
            var x = width
            for (index, size) in row.reversed() {
                x -= size.width
                frames[index] = CGRect(x: x, y: y + (height - size.height), width: size.width, height: size.height)
                x -= gap
            }
            y += height + gap
        }
        return (frames, y - gap)
    }
}

/// A picture in a reply: as wide as the column at most, never enlarged, at most 360 high; a
/// box of 120 while it loads, one line when it could not be read.
enum ImageMetrics {
    static let maxHeight: CGFloat = 360
    /// An image under a step: smaller, the step is not the answer.
    static let stepHeight: CGFloat = 200
    static let loading: CGFloat = 120

    static func size(_ image: CGSize?, column: CGFloat, maxHeight: CGFloat = maxHeight) -> CGSize {
        guard let image else { return CGSize(width: column, height: min(loading, maxHeight)) }
        guard image.width > 0, image.height > 0 else { return CGSize(width: column, height: Theme.metaLine) }
        let scale = min(1, column / image.width, maxHeight / image.height)
        return CGSize(width: floor(image.width * scale), height: floor(image.height * scale))
    }
}

/// Your message past twelve lines: its first ten, fading out, and a line under them to open the
/// rest. A pasted log or file no longer fills the screen.
enum BubbleMetrics {
    static var shown: CGFloat { 10 * Theme.readLine }
    static var footer: CGFloat { max(22, Theme.metaLine + 4) }
    static func folds(_ height: CGFloat) -> Bool { height > 12 * Theme.readLine + 1 }
    static func hiddenLines(_ height: CGFloat) -> Int { max(1, Int(((height - shown) / Theme.readLine).rounded())) }

    /// A message of two or three lines as narrow as it goes without another line, so its last line
    /// is not a word or two under full ones.
    static func balancedWidth(_ text: NSAttributedString, maxWidth: CGFloat, measurer: TextMeasurer) -> CGFloat {
        let height = measurer.size(text, width: maxWidth).height
        guard height > Theme.readLine * 1.5, height < Theme.readLine * 3.5 else { return maxWidth }
        var narrow = maxWidth / 2, wide = maxWidth
        while wide - narrow > 2 {
            let middle = (narrow + wide) / 2
            if measurer.size(text, width: middle).height > height { narrow = middle } else { wide = middle }
        }
        return ceil(wide)
    }
}

/// A message the user did not type, opened from the line that says where it came from: the whole
/// of it in a quiet box under that line, both at the column's edge as the answers are, the mark
/// that folds it after its last word.
enum RelayMetrics {
    static let padding = PlatformInsets(top: 8, left: 12, bottom: 8, right: 12)
    static func textWidth(column: CGFloat) -> CGFloat { max(64, column - padding.left - padding.right) }
    static func height(text: CGFloat) -> CGFloat { padding.top + text + padding.bottom }
}

/// An opened step's box: under the step's text, padded 8 and 12, folded after 12 lines. The
/// text is as wide as the box and carries the side padding itself.
enum DetailMetrics {
    static let foldLines = 12
    static let padding = PlatformInsets(top: 8, left: 12, bottom: 8, right: 12)
    static var footer: CGFloat { max(22, Theme.metaLine + 4) }
    /// A thought in English: a row under its words, the translate button at its right end.
    static let translateRow: CGFloat = 24

    /// A subagent's task and report pad their text to where its steps' text starts.
    static func left(_ detail: StepDetail) -> CGFloat { detail.aroundSteps ? Theme.stepIcon + 8 : padding.left }

    /// Where the box starts: under the step's text, which follows its glyph; under a line with
    /// none, where the answers start.
    static func indent(_ detail: StepDetail) -> CGFloat { detail.underSource ? 0 : CGFloat(detail.depth) * 20 + Theme.stepIcon + 8 }
    static func textWidth(_ detail: StepDetail, column: CGFloat) -> CGFloat { max(64, column - indent(detail)) }
    static func height(text: CGFloat, folded: Bool) -> CGFloat { padding.top + text + padding.bottom + (folded ? footer : 0) }

    static func hiddenLines(_ detail: StepDetail) -> Int {
        detail.full ? 0 : max(0, TranscriptLayout.lineCount(detail.text) - foldLines)
    }
}

enum NoticeMetrics {
    /// Above and below a line that ends with a button: the button (24) is taller than the line (18).
    static let buttonRoom: CGFloat = 3
    static let maxLines: CGFloat = 4
    /// Room kept at the end of the first line for “Retry” or “Switch Model”.
    static let button: CGFloat = 76

    /// Where its text starts: after the failure's mark; a plain note, with nothing to mark, on the
    /// column's edge with the text around it.
    static func indent(_ notice: Notice) -> CGFloat { notice.tone == .failure ? Theme.stepIcon + 8 : 0 }

    static func textWidth(_ notice: Notice, column: CGFloat) -> CGFloat {
        max(64, column - indent(notice) - (notice.retry ? button : 0))
    }
}

enum CodeMetrics {
    static let bottom: CGFloat = 12
    static var footer: CGFloat { max(28, Theme.metaLine + 10) }
    static let copyTarget: CGFloat = 44
    static let padding: CGFloat = 16

    /// A block that names its language has a line for the name; one that does not starts with
    /// the same space it ends with.
    static func header(_ language: String?) -> CGFloat { language == nil ? bottom : max(copyTarget, ceil(Theme.capSize * 1.5) + 16) }

    static func textWidth(_ width: CGFloat, bare: Bool) -> CGFloat {
        max(0, width - padding - (bare ? copyTarget + 6 : padding))
    }

    static func height(lines: Int, folded: Bool, language: String?) -> CGFloat {
        max(copyTarget, header(language) + CGFloat(lines) * Theme.codeLine + (folded ? footer : bottom))
    }

    /// Lines longer than the box fade out at its edge, and in at the other once scrolled `x` in, so
    /// a cut line never reads as the end of the code. False while every line fits: no fade then.
    @MainActor static func fadeEdges(_ mask: CAGradientLayer, width: CGFloat, codeWidth: CGFloat, scrolled x: CGFloat) -> Bool {
        let overflow = codeWidth + 2 - width
        guard overflow > 1, width > 0 else { return false }
        let clear = CGColor(gray: 0, alpha: 0), shown = CGColor(gray: 0, alpha: 1)
        let edge = min(0.2, 28 / width)
        mask.startPoint = CGPoint(x: 0, y: 0.5)
        mask.endPoint = CGPoint(x: 1, y: 0.5)
        mask.colors = [x > 1 ? clear : shown, shown, shown, x < overflow - 1 ? clear : shown]
        mask.locations = [0, NSNumber(value: Double(edge)), NSNumber(value: Double(1 - edge)), 1]
        return true
    }
}

/// A table's column widths and row heights: each column as wide as its widest cell when they all
/// fit. Otherwise, on the Mac, the text column's width is shared among them (`shared`) and cells
/// wrap; on the phone the table runs past the text column and scrolls sideways, only a long cell
/// wrapping. A column is set to the side the table asks for, its header with it.
struct TableLayout: @unchecked Sendable {
    static let gutter: CGFloat = 16
    static let padding: CGFloat = 4

    var widths: [CGFloat]
    var rows: [(cells: [NSAttributedString], height: CGFloat)]
    /// Whether the first row is a header.
    var headed: Bool
    var height: CGFloat { rows.reduce(0) { $0 + $1.height } }

    /// Each cell's text as it is drawn, every row as long as the others.
    static func cells(header: [[InlineRun]], rows: [[[InlineRun]]]) -> [[NSAttributedString]] {
        let columns = max(header.count, rows.map(\.count).max() ?? 0)
        let headStyle = TextStyles.paragraph(line: Theme.metaLine)
        let cellStyle = TextStyles.paragraph(line: Theme.tableLine)
        func cell(_ runs: [InlineRun], head: Bool) -> NSAttributedString {
            head ? TextStyles.inline(runs, font: Theme.meta(.medium), color: Theme.t3, line: Theme.metaLine, paragraph: headStyle)
                 : TextStyles.inline(runs, font: Theme.ui(), color: Theme.t1, strong: Theme.t1, line: Theme.tableLine, paragraph: cellStyle)
        }
        // A table HTML writes without a header has none, not an empty first row.
        let all = (header.isEmpty ? [] : [header.map { cell($0, head: true) }]) + rows.map { $0.map { cell($0, head: false) } }
        return all.map { row in row + Array(repeating: NSAttributedString(), count: max(0, columns - row.count)) }
    }

    static func make(alignments: [TableAlignment], header: [[InlineRun]], rows: [[[InlineRun]]], width: CGFloat, measurer: TextMeasurer) -> TableLayout {
        let filled = cells(header: header, rows: rows)
        let columns = filled.first?.count ?? 0
        let unwrapped = filled.map { $0.map { measurer.size($0, width: 10_000).width } }
        let natural = (0..<columns).map { column in unwrapped.map { $0[column] }.max() ?? 0 }
        // As wide as what it holds, its lines ending a gutter past the last column.
        var widths = natural.map { $0 + gutter }
        if widths.reduce(0, +) > width {
            #if os(macOS)
            widths = shared(widths, in: width, keep: 160 * Theme.fontScale) {
                (0..<columns).map { column in
                    zip(filled, unwrapped).reduce(CGFloat(0)) { widest, row in
                        row.1[column] > widest ? max(widest, measurer.longestWord(row.0[column])) : widest
                    } + gutter
                }
            }
            #else
            // A column wraps past most of the text column's width; if that makes it all fit, the
            // room left goes back to the columns that wrap.
            let full = widths
            widths = full.map { min($0, width * 0.7) }
            let room = width - widths.reduce(0, +)
            if room > 0 {
                let cut = zip(full, widths).map { $0 - $1 }
                let total = cut.reduce(0, +)
                widths = zip(widths, cut).map { $0 + room * $1 / total }
            }
            #endif
        }
        let measured = filled.map { row -> (cells: [NSAttributedString], height: CGFloat) in
            let height = row.enumerated().map { index, text in measurer.size(text, width: widths[index] - gutter).height }.max() ?? 0
            // To their side only now: measured for its width, text set to the right is as wide as its room.
            let cells = row.enumerated().map { index, text -> NSAttributedString in
                guard index < alignments.count, alignments[index] != .leading else { return text }
                let set = NSMutableAttributedString(attributedString: text)
                set.align(alignments[index])
                return set
            }
            return (cells, max(Theme.tableLine, height) + padding * 2)
        }
        return TableLayout(widths: widths, rows: measured, headed: !header.isEmpty)
    }

    #if os(macOS)
    /// Columns that do not all fit in `room`: each keeps the width of what it holds (`full`), up to
    /// `keep`, about ten Chinese characters (the user's choice, 2026-12-12); what is left is shared
    /// by how much each still lacks. Too many columns for that, the widest give way first, each down
    /// to its longest word (`words`), and only when those do not fit either are words cut.
    private static func shared(_ full: [CGFloat], in room: CGFloat, keep: CGFloat, words: () -> [CGFloat]) -> [CGFloat] {
        let kept = full.map { min($0, keep) }
        let spare = room - kept.reduce(0, +)
        if spare >= 0 {
            let part = spare / (full.reduce(0, +) - kept.reduce(0, +))
            return zip(full, kept).map { $1 + ($0 - $1) * part }
        }
        let least = zip(kept, words()).map { min($0, $1) }
        let whole = least.reduce(0, +) <= room
        func widths(_ most: CGFloat) -> [CGFloat] {
            whole ? zip(kept, least).map { max($1, min($0, most)) } : least.map { min($0, most) }
        }
        // The most a column may have for all of them to fit, halved down to.
        var low: CGFloat = 0, high = keep
        for _ in 0..<24 {
            let most = (low + high) / 2
            if widths(most).reduce(0, +) <= room { low = most } else { high = most }
        }
        return widths(low)
    }
    #endif
}

extension TableLayout {
    /// Each row's cells from `origin`, a line `line` thick under each row but the last; `scale`,
    /// the screen's pixels to a point, for the links' lines.
    @MainActor func draw(at origin: CGPoint, width: CGFloat, line: CGFloat, scale: CGFloat) {
        var y = origin.y
        for (index, row) in rows.enumerated() {
            for (text, frame) in cells(of: row, top: y, left: origin.x) { TextDrawer.shared.draw(text, in: frame, scale: scale) }
            y += row.height
            if index < rows.count - 1 {
                Drawing.fill(CGRect(x: origin.x, y: y - 1, width: min(width, widths.reduce(0, +)), height: line), radius: 0, color: Theme.line)
            }
        }
    }

    /// Where its links are, from `origin`: what a click or a tap on one opens.
    @MainActor func links(at origin: CGPoint) -> [TextLink] {
        var y = origin.y
        var found: [TextLink] = []
        for row in rows {
            for (text, frame) in cells(of: row, top: y, left: origin.x) { found += TextDrawer.shared.links(in: text, rect: frame) }
            y += row.height
        }
        return found
    }

    private func cells(of row: (cells: [NSAttributedString], height: CGFloat), top: CGFloat, left: CGFloat) -> [(NSAttributedString, CGRect)] {
        var x = left
        return row.cells.enumerated().map { column, text in
            defer { x += widths[column] }
            return (text, CGRect(x: x, y: top + Self.padding, width: widths[column] - Self.gutter, height: row.height))
        }
    }
}
