import OrZenKit
import SwiftUI

/// What is on screen, top first: each row with how far its top is below the top of the text, and
/// the turn the first is in. Put back, the first row still there goes where it was; none left, the
/// turn's first row does.
struct OnScreen {
    var rows: [(id: String, offset: CGFloat)]
    var turnId: String?
    var atBottom: Bool
}

extension OnScreen {
    init(_ anchor: ScrollAnchor) {
        self.init(rows: [(anchor.rowId, anchor.offset)], turnId: anchor.turnId, atBottom: anchor.atBottom)
    }
}

/// What changed from one build to the next. Rows keep their order, so what changed lies between
/// the rows that match at the start and at the end; only that span is replaced. Of the rows that
/// stay, those whose content or height changed (a picture that arrived) are shown again.
struct RowChanges {
    private let old: [TranscriptRow], oldHeights: [String: CGFloat], new: [TranscriptRow]
    private let prefix: Int, suffix: Int

    init(from old: [TranscriptRow], heights oldHeights: [String: CGFloat], to new: [TranscriptRow]) {
        self.old = old
        self.oldHeights = oldHeights
        self.new = new
        var prefix = 0
        while prefix < old.count, prefix < new.count, old[prefix].id == new[prefix].id { prefix += 1 }
        var suffix = 0
        while suffix < old.count - prefix, suffix < new.count - prefix, old[old.count - 1 - suffix].id == new[new.count - 1 - suffix].id { suffix += 1 }
        self.prefix = prefix
        self.suffix = suffix
    }

    /// In the old rows.
    var removed: Range<Int> { prefix..<(old.count - suffix) }
    /// In the new rows.
    var inserted: Range<Int> { prefix..<(new.count - suffix) }
    /// Rows only stayed, some perhaps showing something new.
    var keepsRows: Bool { removed.isEmpty && inserted.isEmpty }
    /// The new rows that match at the end.
    var below: Int { suffix }

    /// Rows that stay but show something else, in the new rows, by their heights once shown.
    func changed(heights: [String: CGFloat]) -> [Int] {
        func differs(_ before: Int, _ after: Int) -> Bool {
            old[before] != new[after] || oldHeights[old[before].id] != heights[new[after].id]
        }
        return (0..<prefix).filter { differs($0, $0) } + (0..<suffix).compactMap { offset in
            differs(old.count - 1 - offset, new.count - 1 - offset) ? new.count - 1 - offset : nil
        }
    }
}

/// A conversation's rows as the transcript shows them, the same on the Mac and the phone: built
/// and measured off the main thread (`TranscriptLayout`), one build at a time, each row's text and
/// height kept from the build before while the row is unchanged; a row the person opened or closed
/// stays where it is. Each app's controller adds its table or collection view, the scrolling and
/// the cells.
@MainActor
class TranscriptRows: NSObject {
    private(set) var rows: [TranscriptRow] = []
    /// Each row's index, by id.
    private var rowIndexes: [String: Int] = [:]
    weak var model: ConversationModel?
    weak var host: HostModel?
    weak var app: AppModel?
    private var listener: UUID?
    var columnWidth: CGFloat = 0
    var fontScale: CGFloat = Theme.fontScale
    /// The width requested by the view. The Mac keeps its displayed layout until the new one
    /// arrives, so it does not have to remeasure the transcript on the main thread during a resize.
    var requestedColumnWidth: CGFloat { columnWidth }
    /// Only the turns the conversation had itself: a side question shows what was asked on it,
    /// not the turns of the conversation it was forked from to take its context.
    var ownTurnsOnly = false
    /// Row heights at the current column width, from the last build; rows measured since are added here.
    var heights: [String: CGFloat] = [:]
    private var markdown: [String: (text: String, blocks: [MarkdownBlock])] = [:]
    private(set) var texts: [String: MeasuredText] = [:]
    private var tables: [String: MeasuredTable] = [:]
    let measurer = TextMeasurer()
    private var building = false
    private var buildAgain = false
    /// Opened before the view was laid out: built at a guessed width, every row would be measured
    /// again once the real one is known, so the build waits for it.
    var waitingForWidth = false
    /// Every turn's work open (`-OrZenExpandSteps`), for measuring the longest transcripts.
    var opensAll = false
    /// Following the newest text. Only the person's own scrolling changes it; resizing, new rows
    /// and the composer growing keep the bottom in view while it is set.
    var pinned = true
    /// Well above the foot, by the person's hand: the way back down shows. Told as it turns.
    var onAway: ((Bool) -> Void)?
    private(set) var isAway = false
    /// A row the person opened or closed, and the model's revision that holds the change: the
    /// build that shows it keeps that row where it is, what it opened unfolding below it.
    private var clicked: (row: String, revision: Int, inSight: Bool)?
    /// Pictures from the web the person chose to load: an address in a reply can carry what the
    /// agent read out to whoever runs that server, so none loads by itself.
    var remoteAllowed: Set<String> = []
    /// Pictures this transcript waits for, told once each when they arrive.
    private var awaited: Set<String> = []
    private var clock: Timer?
    /// Lets an arriving answer out at an even pace.
    let pacer = StreamPacer()

    override init() {
        super.init()
        pacer.onStep = { [weak self] in self?.scheduleBuild() }
        clock = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] timer in
            guard let self else { return timer.invalidate() }
            MainActor.assumeIsolated { self.tick() }
        }
    }

    // MARK: What each app does its own way

    /// Shows a build: `initial` for a conversation's first rows, which open at the place kept.
    func apply(_ prepared: PreparedLayout, initial: Bool) {}

    /// What is on screen now.
    func onScreen() -> OnScreen? { nil }

    /// The row the person clicked, where it is now, and behind it what else is on screen.
    func onScreen(row id: String) -> OnScreen? { nil }

    /// The screen's pixels to a point, for rows to start on the pixel grid.
    var pixelScale: CGFloat { 2 }

    /// Once a second: the running turn's clock.
    func tick() {}

    /// Whether the person can see the transcript now: words arriving move in only then.
    var isSeen: Bool { true }

    /// A picture arrived: rows whose height depends on it are measured again.
    func imageArrived() { scheduleBuild() }

    /// Asks for a picture this transcript shows and has not got, and to be told when it comes:
    /// also when it is already on its way for another page, which may be gone by then.
    func awaitPicture(_ key: String, fetch: @escaping @MainActor () async throws -> Data) {
        guard ImageStore.shared.awaited(key), awaited.insert(key).inserted else { return }
        ImageStore.shared.request(key, fetch: fetch) { [weak self] in
            self?.awaited.remove(key)
            self?.imageArrived()
        }
    }

    // MARK: Binding

    /// Another conversation: the one before keeps its place, and what was built for it goes.
    func change(to model: ConversationModel) {
        release()
        self.model = model
        pacer.reset()
        markdown = [:]
        texts = [:]
        tables = [:]
        heights = [:]
        listener = model.listen { [weak self] in self?.scheduleBuild() }
    }

    /// Lets the conversation go, keeping its place for when it opens again.
    func close() {
        release()
        clock?.invalidate()
    }

    private func release() {
        guard let old = model else { return }
        old.dropUnread()
        keepPlace()
        if let listener { old.stopListening(listener) }
        listener = nil
    }

    /// Keeps where the transcript is, in the model and in the local copy, for when it opens again.
    func keepPlace() {
        guard let model, let spot = onScreen(), let first = spot.rows.first else { return }
        model.scrollAnchor = ScrollAnchor(rowId: first.id, turnId: spot.turnId, offset: first.offset, atBottom: pinned)
        host?.saveLocalCopy(model)
    }

    func setAway(_ away: Bool) {
        guard away != isAway else { return }
        isAway = away
        onAway?(away)
    }

    // MARK: Building

    func input() -> LayoutInput? {
        guard let model, let host else { return nil }
        let conversation = host.conversations[model.id]
        if model.openedByNotice {
            model.openedByNotice = false
            pacer.showAll()
        }
        let paced = pacer.pace(Array(model.items.values), turns: model.turns, catchUps: model.catchUps, seen: isSeen)
        let items = ownTurnsOnly ? Self.own(paced.items, turns: model.turns) : paced.items
        var input = LayoutInput(items: items, turns: model.turns, cwd: conversation?.cwd ?? "",
                           defaultAgent: conversation?.agent ?? "", agents: host.agents, toggled: opensAll ? Set(model.turns.keys) : model.toggled,
                           openedSteps: model.openedSteps, opensAll: opensAll, openedBlocks: model.openedBlocks, width: columnWidth,
                           imageScope: imageScope, resume: model.pendingResume, senders: host.senders(to: model, others: app?.hosts ?? []),
                           translations: model.translations, showingTranslation: model.showingTranslation, translating: model.translating,
                           canTranslate: translator != nil, forkedFrom: ownTurnsOnly ? nil : conversation?.forkedFrom, revision: model.revision)
        input.quiet = paced.quiet
        input.branching = model.branching
        input.names = host.linkedNames(in: model, others: app?.hosts ?? [])
        input.foldsExchanges = conversation?.isCoordinator == true
        input.queueHeld = conversation?.queueHeld == true
        // The Mac lists them over its composer (`QueueTray`).
        #if os(iOS)
        input.showsQueued = true
        #endif
        return input
    }

    /// A fork's own items: those of the turns it had itself, and what came outside any turn
    /// since its first one; the copied turns, and what lay between them, are the conversation's
    /// it came from.
    static func own(_ items: [Item], turns: [String: Turn]) -> [Item] {
        let own = Set(turns.values.filter { $0.copiedFrom == nil }.map(\.id))
        guard let start = items.filter({ $0.turnId.map(own.contains) == true }).map(\.position).min() else { return [] }
        return items.filter { item in item.turnId.map(own.contains) ?? (item.position > start) }
    }

    /// The transcript left sight (the app in the background, the window covered): the answer on
    /// its way shows in full now, and what comes before it is seen again shows at once.
    func leftSight() {
        pacer.showAll()
        scheduleBuild()
    }

    /// With much history loaded, a conversation opening builds only the newest turns at once,
    /// enough for the screen at the bottom; the rest follows from the background and goes in above.
    static let firstScreenItems = 80

    /// A conversation opening, for both apps: it follows the foot unless its place was kept further
    /// up. At the foot of a long one only the newest turns are laid out first (`partial`), the
    /// rest following from the background; a place further up in a long one (`above`) needs the
    /// turns above the newest, and each app chooses how to wait for them.
    func opening(_ model: ConversationModel) -> (input: LayoutInput, partial: Bool, above: Bool)? {
        guard var input = input() else { return nil }
        pinned = model.scrollAnchor?.atBottom ?? true
        let long = input.items.count > Self.firstScreenItems
        if long, pinned { input.items = Self.newest(input.items) }
        return (input, long && pinned, long && !pinned)
    }

    /// The newest items, from the start of a turn so the turns shown are whole.
    static func newest(_ items: [Item]) -> [Item] {
        let sorted = items.sorted { $0.position < $1.position }
        var start = sorted.count - firstScreenItems
        if let turn = sorted[start].turnId {
            while start > 0, sorted[start - 1].turnId == turn { start -= 1 }
        }
        return Array(sorted[start...])
    }

    /// A text size being laid out ahead of the one drawn (`FontScale.leader`).
    private(set) var leading: CGFloat?
    /// While the size it laid out shows: the layout to go with it is the one in hand.
    private(set) var showingLead = false

    /// Lays the rows out at a new text size before the app shows it: false with nothing to wait
    /// for, the rows not shown or none yet.
    func lead(_ scale: CGFloat) -> Bool {
        guard isSeen, !rows.isEmpty, !waitingForWidth, input() != nil else { leading = nil; return false }
        leading = scale
        scheduleBuild()
        return true
    }

    /// Later changes are built off the main thread, one at a time; changes that arrive meanwhile
    /// start one more build when it ends. A build for a conversation no longer shown is dropped.
    func scheduleBuild() {
        guard !waitingForWidth else { return }
        guard !building else { buildAgain = true; return }
        guard var input = input() else { return }
        input.width = requestedColumnWidth
        input.fontScale = leading ?? Theme.fontScale
        building = true
        let same = input.width == columnWidth && input.fontScale == fontScale
        let texts = same ? self.texts : [:], tables = same ? self.tables : [:]
        let markdown = self.markdown, model = self.model
        let wanted = input
        let started = ContinuousClock.now
        Task { [weak self] in
            let prepared = await Task.detached(priority: .userInitiated) {
                TranscriptLayout.prepare(wanted, texts: texts, markdown: markdown, tables: tables)
            }.value
            guard let self else { return }
            self.building = false
            let built = Perf.milliseconds(since: started)
            if self.model === model, prepared.width == self.requestedColumnWidth, prepared.fontScale == (self.leading ?? Theme.fontScale) {
                let applied = ContinuousClock.now
                // The new text size shows everywhere in the turn its layout does.
                if let leading = self.leading {
                    self.leading = nil
                    self.showingLead = true
                    FontScale.shared.show(leading)
                    self.showingLead = false
                }
                self.apply(prepared, initial: false)
                let main = Perf.milliseconds(since: applied)
                if main > 4 || built > 50 {
                    Perf.log.info("transcript update rows=\(prepared.rows.count) items=\(wanted.items.count) build=\(built, format: .fixed(precision: 1)) main=\(main, format: .fixed(precision: 1))")
                }
            } else if self.model === model {
                self.buildAgain = true
            }
            if self.buildAgain {
                self.buildAgain = false
                self.scheduleBuild()
            }
        }
    }

    /// A build's rows and what was measured for them.
    func keep(_ prepared: PreparedLayout) {
        rows = prepared.rows
        rowIndexes = prepared.rowIndexes
        texts = prepared.texts
        tables = prepared.tables
        markdown = prepared.markdown
        heights = prepared.heights
    }

    /// The row the person just opened or closed, once the build that holds the change has come:
    /// where it is now, for it to stay there.
    func heldRow(_ prepared: PreparedLayout, initial: Bool) -> OnScreen? {
        guard let clicked, prepared.revision >= clicked.revision else { return nil }
        self.clicked = nil
        guard !initial, var held = onScreen(row: clicked.row) else { return nil }
        if clicked.inSight, let first = held.rows.first, first.id == clicked.row, first.offset < 0 { held.rows[0].offset = 0 }
        return held
    }

    /// A new column width rewraps the text: every row is measured again.
    func measureAgain(width: CGFloat) {
        columnWidth = width
        texts = [:]
        tables = [:]
        heights = [:]
    }

    func index(of id: String) -> Int? { rowIndexes[id] }

    /// The row a place kept goes back to, with how far below the top it stood: the first of those
    /// on screen still here, else its turn's line or first row at the first one's offset.
    func spot(of place: OnScreen) -> (index: Int, offset: CGFloat)? {
        for row in place.rows {
            if let index = index(of: row.id) { return (index, row.offset) }
        }
        guard let turn = place.turnId, let index = index(of: "header:\(turn)") ?? rows.firstIndex(where: { $0.turnId == turn }) else { return nil }
        return (index, place.rows.first?.offset ?? 0)
    }

    /// Where a conversation opened from the notice of an ended turn starts (`ConversationModel.unread`):
    /// the first such answer, below the message it answers. Nil until that turn is built, as it
    /// may arrive only once the Host is reached.
    func unreadRow() -> Int? {
        guard let model, let unread = model.unread else { return nil }
        let ended = model.turns.values.filter { turn in
            guard turn.reverted == nil, turn.status != "cancelled", let end = TimeText.date(turn.completedAt), end <= unread.until else { return false }
            return unread.after.map { end > $0 } ?? true
        }
        guard let turn = ended.min(by: { $0.position < $1.position }),
              var index = rows.firstIndex(where: { $0.turnId == turn.id }) else { return nil }
        while index + 1 < rows.count, rows[index + 1].turnId == turn.id, case .user = rows[index].content { index += 1 }
        return index
    }

    // MARK: Rows

    /// A built row's height on whole pixels; only rows after the column width changes are measured
    /// here on the main thread.
    func height(of row: TranscriptRow) -> CGFloat {
        if let height = heights[row.id] { return onPixels(height) }
        let height = Theme.gap(row.gap) + TranscriptLayout.contentHeight(row, width: columnWidth, text: text(row), opened: model?.openedBlocks ?? [],
                                                                        scope: imageScope, measurer: measurer)
        heights[row.id] = height
        return onPixels(height)
    }

    /// Rounded up to whole pixels, so rows start on the pixel grid and a place put back after
    /// history arrives lands exactly. At least 1: the Mac's table throws for a row that is not
    /// taller than 0, and thrown inside a task on the main actor, that leaves the concurrency
    /// runtime's bookkeeping behind and the app crashes a moment later.
    func onPixels(_ height: CGFloat) -> CGFloat {
        let scale = pixelScale
        return max(1, (height * scale).rounded(.up) / scale)
    }

    func isFolded(_ row: TranscriptRow) -> Bool { TranscriptLayout.isFolded(row, opened: model?.openedBlocks ?? [], text: texts[row.id]) }

    /// The row's attributed text and size, from the build, else measured now.
    func text(_ row: TranscriptRow) -> MeasuredText? {
        if let measured = texts[row.id], measured.shows(row) { return measured }
        let measured = TranscriptLayout.text(for: row, width: columnWidth, cached: nil, measurer: measurer)
        texts[row.id] = measured
        return measured
    }

    // MARK: What the rows do

    /// Opens or closes a step or a line of steps, `row` the row clicked; a step whose output
    /// arrived cut is fetched in full to be read.
    func toggle(step id: String, row: String? = nil) {
        guard let model else { return }
        hold(row ?? id)
        model.toggle(step: id)
        if model.openedSteps.contains(id) { host?.fetchFull(id, in: model) }
    }

    /// Opens or closes a turn's work, or a run of rewound turns.
    func toggleTurn(_ id: String, row: String) {
        hold(row)
        model?.toggle(turn: id)
    }

    /// Opens a long message of yours, a long code block or a step's output in full.
    func openBlock(_ id: String) {
        hold(id)
        model?.open(block: id)
    }

    /// Opens or folds the line saying where a message came from, or a run of a coordinator's exchanges: one of each open at a time, opening one folds the one open
    /// before.
    func toggleSource(_ key: String, row: String) {
        guard let model else { return }
        if !model.openedSteps.contains(key) {
            let run = key.hasPrefix("exchanges:")
            model.openedSteps = model.openedSteps.filter { other in
                run ? !other.hasPrefix("exchanges:") : model.items[other]?.kind != "user"
            }
        }
        toggle(step: key, row: row)
    }

    /// Folds a message the user did not type from the mark after its last word: the line that
    /// says where it came from stays, brought into sight when the message ran past it.
    func fold(relayed id: String) {
        guard let model else { return }
        hold("from:\(id)", inSight: true)
        model.toggle(step: id)
    }

    /// The clicked row stays where it is in the build that shows the change; `inSight`, no higher
    /// than the top of the screen.
    private func hold(_ row: String, inSight: Bool = false) {
        clicked = (row, (model?.revision ?? 0) + 1, inSight)
    }

    // MARK: An answer's actions

    /// The machine that translates: the conversation's own when it has the plugin, else any
    /// connected one that has.
    var translator: HostModel? {
        if let host, host.isConnected, host.offers("translate.text") { return host }
        return app?.hosts.first { $0.isConnected && $0.offers("translate.text") }
    }

    /// Items whose words change between languages in the next build: their rows are rewritten in
    /// place rather than swapped (`rewriting` is read by each app's transcript as it applies).
    var rewriting: Set<String> = []
    /// What came back of a translation some of whose requests failed, by item: the answer shows as
    /// written again, and the next tap asks only for the rest.
    private var partial: [String: (text: String, translated: [Int: String])] = [:]

    /// An answer or a thought in Chinese or back: fetched the first time, shown at once after.
    func toggleTranslation(_ itemId: String) {
        guard let model, !model.translating.contains(itemId), let item = model.items[itemId] else { return }
        if model.translations[itemId] != nil {
            rewriting.insert(itemId)
            model.flipTranslation(itemId)
            return
        }
        guard let translator else { return }
        let conversationId = translator === host ? model.id : nil
        // A paragraph at a time, a few to a request, every request at once; each shown as it
        // comes back, the rest still in English until theirs does.
        let text = item.text
        let chunks = TranslationChunks.split(text)
        let kept = partial.removeValue(forKey: itemId).flatMap { $0.text == text ? $0.translated : nil } ?? [:]
        let batches = TranslationChunks.batches(chunks).filter { batch in batch.contains { kept[$0] == nil } }
        guard !batches.isEmpty else { return }
        let batched = translator.offers("translate.batch")
        model.translation(itemId, waiting: true)
        // Shown as they come, but never while the words are still being rewritten for the last.
        let arrivals = TranslationArrivals { [weak self, weak model] translated in
            let shown = chunks.enumerated().compactMap { index, chunk in translated[index].map { $0.isEmpty ? nil : $0 } ?? chunk.text }
            self?.rewriting.insert(itemId)
            model?.translation(itemId, waiting: true, text: shown.joined(separator: "\n\n"))
        }
        arrivals.translated = kept
        Task { [weak self, weak model] in
            var failure: Error?
            await withTaskGroup(of: (indices: [Int], texts: [String]?, error: String?).self) { group in
                for batch in batches {
                    let texts = batch.map { chunks[$0].text }
                    group.addTask {
                        do {
                            let result = batched ? try await translator.translate(batch: texts, conversationId: conversationId)
                                : [try await translator.translate(texts.joined(separator: "\n\n"), conversationId: conversationId)]
                            return (batch, result, nil)
                        } catch {
                            return (batch, nil, error.localizedDescription)
                        }
                    }
                }
                for await result in group {
                    guard let texts = result.texts else {
                        failure = failure ?? NSError(domain: "translate", code: 0, userInfo: [NSLocalizedDescriptionKey: result.error ?? ""])
                        continue
                    }
                    // Without the plugin's batches, one text for them all, in the first's place.
                    if texts.count == result.indices.count {
                        for (index, text) in zip(result.indices, texts) { arrivals.translated[index] = text }
                    } else if let first = result.indices.first, let text = texts.first {
                        arrivals.translated[first] = text
                        for index in result.indices.dropFirst() { arrivals.translated[index] = "" }
                    }
                    arrivals.arrived()
                }
            }
            await arrivals.settle()
            model?.translation(itemId, waiting: false)
            if failure != nil {
                if !arrivals.translated.isEmpty { self?.partial[itemId] = (text, arrivals.translated) }
                model?.dropTranslation(itemId)
            }
            if let failure { self?.app?.lastError = String(localized: "翻译失败：\(failure.localizedDescription)") }
        }
    }

    /// The whole answer as written, to copy.
    func answerText(_ itemId: String) -> String? { model?.items[itemId]?.text }

    /// A new conversation that ends with this turn, opened.
    func branch(turnId: String) {
        guard let app, let host, let model, let row = rows.first(where: { $0.turnId == turnId }) else { return }
        var text = "", attachments: [AttachmentRef] = []
        if case .user(let message) = row.content { text = message.text; attachments = message.attachments }
        app.branch(MessageTarget(host: host.id, conversationId: model.id, turnId: turnId, text: text, attachments: attachments))
    }

    /// The row a quote in your message quotes: the first, from the top, whose words hold its
    /// opening; nil when it is not loaded or not from here.
    func quotedRow(_ words: String) -> Int? {
        func squeezed(_ text: String) -> String { text.filter { !$0.isWhitespace } }
        // A list quoted as Markdown writes it, the row's drawn with bullets: both without them.
        let unlisted = words.split(separator: "\n", omittingEmptySubsequences: false).map { $0.replacing(/^\s*(?:[-*+]|\d+[.)])\s+/, with: "") }
        let opening = String(squeezed(unlisted.joined(separator: "\n")).prefix(24))
        guard !opening.isEmpty else { return nil }
        return rows.firstIndex { row in
            if case .user = row.content { return false }
            return TranscriptLayout.searchText(row.content).map { squeezed(QuoteDraft.plain($0)).contains(opening) } ?? false
        }
    }

    /// The conversation a branch came from.
    func openConversation(_ id: String) {
        guard let app, let host else { return }
        app.selection = .conversation(host: host.id, id: id)
    }

    /// A failed turn's message, to send again from there: while the conversation is idle, and not
    /// in a subagent's, which is only read.
    func retryTarget(turnId: String?) -> MessageTarget? {
        guard let turnId, let host, let model, !model.readOnly, host.conversations[model.id]?.status == .idle,
              let row = rows.first(where: { $0.turnId == turnId }), case .user(let message) = row.content else { return nil }
        return MessageTarget(host: host.id, conversationId: model.id, turnId: turnId, text: message.text, attachments: message.attachments)
    }

    var imageScope: String { "\(host?.id ?? "")|\(model?.id ?? "")" }
}

/// The batches of one translation as they come back. Each is shown at once, unless the words are
/// still being rewritten for the one before: then it waits for that to end, with any others that
/// come meanwhile, so one rewrite never starts over another.
@MainActor
final class TranslationArrivals {
    var translated: [Int: String] = [:]
    private let show: ([Int: String]) -> Void
    private var shownAt: ContinuousClock.Instant?
    private var held = false
    private static let gap = Duration.milliseconds(Int(Rewrite.duration * 1000) + 80)

    init(show: @escaping ([Int: String]) -> Void) { self.show = show }

    func arrived() {
        guard let shownAt, ContinuousClock.now < shownAt + Self.gap else { return showNow() }
        guard !held else { return }
        held = true
        Task { [weak self] in
            try? await Task.sleep(until: shownAt + Self.gap)
            self?.release()
        }
    }

    /// Once the last batch is in: what is held back is shown before the translation ends.
    func settle() async {
        guard held, let shownAt else { return }
        try? await Task.sleep(until: shownAt + Self.gap)
        release()
    }

    private func release() {
        guard held else { return }
        held = false
        showNow()
    }

    private func showNow() {
        shownAt = .now
        show(translated)
    }
}
