#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// Everything a transcript build needs, copied so it can run off the main thread.
struct LayoutInput: Sendable {
    var items: [Item]
    /// How the conversation is held in part: where its blanks go, and which section each row is of.
    var records = HeldRecords()
    var sectionHeights = SectionHeights()
    /// The screen's pixels to a point.
    var pixelScale: CGFloat = 2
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
    /// The answer being let out, and how much of it is in `items` (`StreamPacer`).
    var arriving: (answer: String, out: Int)?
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
    /// Its lines, for an answer being let out (`AnswerPath`); found by the build that made it.
    private(set) var lines: [TextLine] = []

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

    /// Before a view has it: the layout is the view's from then on.
    func findLines(_ measurer: TextMeasurer) {
        guard lines.isEmpty, text.length > 0 else { return }
        lines = laidOut.map { TextMeasurer.lines($0.container) } ?? measurer.lines(text, width: width)
    }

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
    /// The section each row is of (`HeldRecords.sections(of:)`), and how high the sections are.
    var sections: [Int?] = []
    var sectionHeights = SectionHeights()
    var heights: [String: CGFloat]
    var places = RowPlaces()
    var texts: [String: MeasuredText]
    var tables: [String: MeasuredTable] = [:]
    var markdown: [String: (text: String, blocks: [MarkdownBlock])]
    var width: CGFloat
    var fontScale: CGFloat = Theme.fontScale
    var revision: Int
    var quiet = false
    /// The lines of the answer being let out.
    var path: AnswerPath?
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
        let (rows, kept) = Self.rows(input, markdown: markdown)
        let measurer = TextMeasurer()
        let ahead = measuredAhead(rows, input: input, texts: texts, tables: tables)
        let texts = texts.merging(ahead.texts) { $1 }, tables = tables.merging(ahead.tables) { $1 }
        var heights: [String: CGFloat] = [:]
        var measured: [String: MeasuredText] = [:]
        var measuredTables: [String: MeasuredTable] = [:]
        // From the foot up: the newest rows, and those just above what is already there when
        // history arrives, are the next to be shown.
        var toLayOut = ahead.texts.isEmpty ? laidOutRows : 0
        let arriving = input.arriving.map { $0.answer + "#" }
        for row in rows.reversed() {
            if case .space = row.content { continue }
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
            if let arriving, row.id.hasPrefix(arriving) { text?.findLines(measurer) }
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
        let sections = input.records.sections(of: rows)
        let sectionHeights = blankHeights(rows, sections: sections, input: input, heights: &heights)
        var prepared = PreparedLayout(rows: rows, rowIndexes: Dictionary(rows.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first }),
                              sections: sections, sectionHeights: sectionHeights, heights: heights,
                              places: RowPlaces(rows, sections: sections, records: input.records, heights: heights, scale: input.pixelScale), texts: measured, tables: measuredTables, markdown: kept, width: input.width, fontScale: input.fontScale,
                              revision: input.revision, quiet: input.quiet)
        prepared.path = input.arriving.map {
            AnswerPath($0.answer, out: $0.out, rows: rows, indexes: prepared.rowIndexes, heights: prepared.places.heights, texts: measured, opened: input.openedBlocks)
        }
        return prepared
    }

    /// The rows alone, not measured, and the answers as parsed for them.
    static func rows(_ input: LayoutInput, markdown: [String: (text: String, blocks: [MarkdownBlock])] = [:])
        -> (rows: [TranscriptRow], markdown: [String: (text: String, blocks: [MarkdownBlock])]) {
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
        let rows = builder.rows(items: input.items, turns: input.turns, defaultAgent: input.defaultAgent, resume: input.resume, layout: input.records.layout).map { row in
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
        return (rows, kept)
    }

    /// The heights of the sections laid out, kept for when they are not, and those of the blanks.
    private static func blankHeights(_ rows: [TranscriptRow], sections: [Int?], input: LayoutInput, heights: inout [String: CGFloat]) -> SectionHeights {
        var kept = input.sectionHeights
        guard input.records.isSectioned else { return kept }
        kept.set(width: input.width, scale: input.fontScale)
        var laidOut: [Int: CGFloat] = [:]
        for (row, section) in zip(rows, sections) {
            if let section { laidOut[section, default: 0] += onPixels(heights[row.id] ?? 0, scale: input.pixelScale) }
        }
        // One let go whose rows are all folded away into others' lines is as high as nothing.
        for start in input.records.held where laidOut[start] == nil { laidOut[start] = 0 }
        kept.note(laidOut, records: input.records) { turn in (input.turns[turn]?.isRunning == true) != input.toggled.contains(turn) }
        let outline = input.records.outline
        for row in rows {
            guard case .space(let blank) = row.content, let index = input.records.index(at: blank.start) else { continue }
            heights[row.id] = kept.height(of: outline[index], open: blank.open, folds: input.foldsExchanges)
        }
        return kept
    }

    /// Rounded up to whole pixels, so rows start on the pixel grid and a place put back after
    /// history arrives lands exactly. At least 1: the Mac's table throws for a row that is not
    /// taller than 0, and thrown inside a task on the main actor, that leaves the concurrency
    /// runtime's bookkeeping behind and the app crashes a moment later.
    static func onPixels(_ height: CGFloat, scale: CGFloat) -> CGFloat { max(1, (height * scale).rounded(.up) / scale) }

    /// `prepared` with one more row at its foot, measured here: a message sent, shown at once.
    static func adding(_ row: TranscriptRow, to prepared: PreparedLayout, opened: Set<String>, scope: String) -> PreparedLayout {
        var next = prepared
        let measurer = TextMeasurer()
        let text = text(for: row, width: prepared.width, cached: prepared.texts[row.id], measurer: measurer, layOut: true)
        next.rowIndexes[row.id] = next.rows.count
        next.rows.append(row)
        next.sections.append(next.sections.last ?? nil)
        next.texts[row.id] = text
        let height = Theme.gap(row.gap) + contentHeight(row, width: prepared.width, text: text, opened: opened, scope: scope, measurer: measurer)
        next.heights[row.id] = height
        next.places.add(height: height, section: next.sections.last ?? nil)
        next.path?.raise(by: next.places.heights.last ?? height)
        return next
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
        // Told from its section (`blankHeights`).
        case .space:
            return 1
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
