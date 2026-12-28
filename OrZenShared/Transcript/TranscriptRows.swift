import OrZenKit
import SwiftUI

/// A conversation's rows as the transcript shows them, the same on the Mac and the phone: built
/// and measured off the main thread (`TranscriptLayout`), one build at a time, each row's text and
/// height kept from the build before while the row is unchanged; a row the person opened or closed
/// stays where it is. Each app's controller adds its table or collection view, the scrolling and
/// the cells.
@MainActor
class TranscriptRows: NSObject {
    private(set) var rows: [TranscriptRow] = []
    private var rowIndexes: [String: Int] = [:]
    private(set) var rowSections: [Int?] = []
    var spans: [Int: Range<Int>] { rowPlaces.spans }
    private(set) var rowPlaces = RowPlaces()
    var needed: Set<Int> = []
    var revealing: (start: Int, then: () -> Void)?
    var sectionsDue: DispatchWorkItem?
    var chosenCame: (() -> Void)?
    /// A place kept that what is here does not reach yet: gone back to once its rows come, unless
    /// the reader has scrolled by then.
    var pendingAnchor: OnScreen?
    var found = FoundWords()
    var onMatches: ((_ count: Int, _ current: Int) -> Void)?
    var seeking: ((FoundWords) -> FoundWords.Step)?
    var searched = false
    var readingFound = false
    private var unreadAsked: Date?
    private var askingUnread = false
    weak var model: ConversationModel?
    weak var host: HostModel?
    weak var app: AppModel?
    private(set) var listener: UUID?
    var columnWidth: CGFloat = 0
    var fontScale: CGFloat = Theme.fontScale
    /// The width requested by the view. The Mac keeps its displayed layout until the new one
    /// arrives, so it does not have to remeasure the transcript on the main thread during a resize.
    var requestedColumnWidth: CGFloat { columnWidth }
    var ownTurnsOnly = false
    /// Row heights at the current column width, from the last build; rows measured since are added here.
    var heights: [String: CGFloat] = [:]
    private var markdown: [String: (text: String, blocks: [MarkdownBlock])] = [:]
    private(set) var texts: [String: MeasuredText] = [:]
    private var tables: [String: MeasuredTable] = [:]
    let measurer = TextMeasurer()
    private var building = false
    private var buildAgain = false
    /// No build starts while a message flies in, its own row already there: several, each taking the
    /// main thread for a frame or two of a long conversation, had the flight and the scrolling under
    /// it drop frames. What came meanwhile is built as it lands.
    var holdsBuilds = false {
        didSet { if oldValue, !holdsBuilds, heldBuild { heldBuild = false; scheduleBuild() } }
    }
    private var heldBuild = false
    /// Behind another page, or kept for when its conversation opens again. What comes meanwhile is
    /// laid out in one go as it is shown again, before its first frame, rather than each time.
    var isPutAway = false {
        didSet { if oldValue, !isPutAway, owesBuild { catchUp() } }
    }
    private var owesBuild = false
    private var catchUps = 0
    private var sent: [(row: TranscriptRow, revision: Int)] = []
    private(set) var shownRevision = 0
    /// Opened before the view was laid out: built at a guessed width, every row would be measured
    /// again once the real one is known, so the build waits for it.
    var waitingForWidth = false
    var passed = (place: 0, upward: false)
    var opensAll = false
    var pinned = true
    var onAway: ((Bool) -> Void)?
    private(set) var isAway = false
    private var clicked: (row: String, revision: Int, inSight: Bool)?
    /// Pictures from the web the person chose to load: an address in a reply can carry what the
    /// agent read out to whoever runs that server, so none loads by itself.
    var remoteAllowed: Set<String> = []
    private var awaited: Set<String> = []
    private var clock: Timer?
    let pacer = StreamPacer()
    private(set) lazy var wordFade = StreamFade(pacer)
    private let gauge = StreamGauge()
    private var askedRevision = 0

    override init() {
        super.init()
        pacer.onStep = { [weak self] in self?.scheduleBuild() }
        wordFade.onFoot = { [weak self] in self?.footMoved() }
        wordFade.onLate = { [weak self] in self?.leftSight() }
        clock = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] timer in
            guard let self else { return timer.invalidate() }
            MainActor.assumeIsolated { self.tick() }
        }
    }

    func apply(_ prepared: PreparedLayout, initial: Bool) {}

    func onScreen() -> OnScreen? { nil }

    func onScreen(row id: String) -> OnScreen? { nil }

    var pixelScale: CGFloat { 2 }

    func tick() {}

    func visibleRows() -> VisibleRows? { nil }

    var isMoving: Bool { false }

    func topRowIndex() -> Int { 0 }

    @objc dynamic func show(found row: Int) {}

    @objc dynamic func markFound(_ ids: Set<String>?) {}

    var chosenRows: ClosedRange<Int>? { nil }

    var isSeen: Bool { true }

    /// A picture arrived: rows whose height depends on it are measured again.
    func imageArrived() { scheduleBuild() }

    /// The records changed, with every few words as an answer comes: those alone are let into the rows
    /// as they are to show, a stretch at a time, rather than built for each time.
    func recordsChanged() {
        if let model, let id = model.wordsOf, askedRevision >= model.otherRevision, isSeen, let item = model.items[id],
           pacer.take(id, length: item.text.utf16.count) {
            return wordFade.resume()
        }
        scheduleBuild()
    }

    @objc dynamic func footMoved() {}

    func awaitPicture(_ key: String, fetch: @escaping @MainActor () async throws -> Data) {
        guard ImageStore.shared.awaited(key), awaited.insert(key).inserted else { return }
        ImageStore.shared.request(key, fetch: fetch) { [weak self] in
            self?.awaited.remove(key)
            self?.imageArrived()
        }
    }

    func change(to model: ConversationModel) {
        release()
        self.model = model
        #if ORZEN_TEST_HOOKS
        ScaleProbe.shown[model.id] = .init(self)
        ScaleProbe.bound.append(.init(self))
        #endif
        pacer.reset()
        markdown = [:]
        texts = [:]
        tables = [:]
        heights = [:]
        sent = []
        heldBuild = false
        owesBuild = false
        needed = []
        revealing = nil
        pendingAnchor = nil
        found = FoundWords()
        seeking = nil
        listener = model.listen(sent: { [weak self] id in self?.showSent(id) }) { [weak self] in self?.recordsChanged() }
    }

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

    func keepPlace() {
        guard let model, let spot = onScreen(), let first = spot.rows.first else { return }
        model.scrollAnchor = ScrollAnchor(rowId: first.id, turnId: spot.turnId, offset: first.offset, atBottom: pinned, section: spot.section?.start)
        host?.saveLocalCopy(model)
    }

    func setAway(_ away: Bool) {
        guard away != isAway else { return }
        isAway = away
        onAway?(away)
    }

    func input() -> LayoutInput? {
        guard let model else { return nil }
        if model.openedByNotice {
            model.openedByNotice = false
            pacer.showAll()
        }
        let paced = pacer.pace(model.records.shownItems, turns: model.turns, catchUps: model.catchUps, seen: isSeen)
        var input = input(of: model.records, items: ownTurnsOnly ? Self.own(paced.items, turns: model.turns) : paced.items)
        input?.quiet = paced.quiet
        input?.arriving = pacer.arriving
        askedRevision = model.revision
        return input
    }

    func input(of records: HeldRecords, items: [Item]) -> LayoutInput? {
        guard let model, let host else { return nil }
        let conversation = host.conversations[model.id]
        var input = LayoutInput(items: items, turns: records.turns, cwd: conversation?.cwd ?? "",
                           defaultAgent: conversation?.agent ?? "", agents: host.agents, toggled: opensAll ? Set(records.turns.keys) : model.toggled,
                           openedSteps: model.openedSteps, opensAll: opensAll, openedBlocks: model.openedBlocks, width: columnWidth,
                           imageScope: imageScope, resume: model.pendingResume, senders: host.senders(to: model, others: app?.hosts ?? []),
                           translations: model.translations, showingTranslation: model.showingTranslation, translating: model.translating,
                           canTranslate: translator != nil, forkedFrom: ownTurnsOnly ? nil : conversation?.forkedFrom, revision: model.revision)
        input.pixelScale = pixelScale
        if !ownTurnsOnly {
            input.records = records
            input.sectionHeights = model.heights
        }
        input.branching = model.branching
        input.edited = model.edited
        input.names = host.linkedNames(in: model, others: app?.hosts ?? [])
        input.foldsExchanges = conversation?.isCoordinator == true
        input.queueHeld = conversation?.queueHeld == true
        #if os(iOS)
        input.showsQueued = true
        #endif
        return input
    }

    static func own(_ items: [Item], turns: [String: Turn]) -> [Item] {
        let own = Set(turns.values.filter { $0.copiedFrom == nil }.map(\.id))
        guard let start = items.filter({ $0.turnId.map(own.contains) == true }).map(\.position).min() else { return [] }
        return items.filter { item in item.turnId.map(own.contains) ?? (item.position > start) }
    }

    func leftSight() {
        pacer.showAll()
        scheduleBuild()
    }

    static let firstScreenItems = 80

    /// A conversation opening, for both apps: it follows the foot unless its place was kept further
    /// up. At the foot of a long one only the newest turns are laid out first (`partial`), the
    /// rest following from the background; a place further up in a long one (`above`) needs the
    /// turns above the newest, and each app chooses how to wait for them.
    func opening(_ model: ConversationModel) -> (input: LayoutInput, partial: Bool, above: Bool)? {
        guard var input = input() else { return nil }
        pinned = model.scrollAnchor?.atBottom ?? true
        let long = input.items.count > Self.firstScreenItems
        if input.records.isSectioned {
            var last = input.records
            last.drop(last.held.subtracting(last.lastSections(holding: Self.firstScreenItems)))
            let partial = pinned && last.held.count < input.records.held.count
            if partial {
                let shown = Set(last.shownItems.map(\.id))
                input.items = input.items.filter { shown.contains($0.id) }
                input.turns = last.turns
                input.records = last
            }
            return (input, partial, long && !pinned)
        }
        if long, pinned { input.items = Self.newest(input.items) }
        return (input, long && pinned, long && !pinned)
    }

    static func newest(_ items: [Item]) -> [Item] {
        let sorted = items.sorted { $0.position < $1.position }
        var start = sorted.count - firstScreenItems
        if let turn = sorted[start].turnId {
            while start > 0, sorted[start - 1].turnId == turn { start -= 1 }
        }
        return Array(sorted[start...])
    }

    private(set) var leading: CGFloat?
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
        guard !holdsBuilds else { heldBuild = true; return }
        if isPutAway, !rows.isEmpty, requestedColumnWidth == columnWidth, Theme.fontScale == fontScale { owesBuild = true; return }
        guard !building else { buildAgain = true; return }
        let copying = ContinuousClock.now
        guard var input = input() else { return }
        let copied = Perf.milliseconds(since: copying)
        input.width = requestedColumnWidth
        input.fontScale = leading ?? Theme.fontScale
        building = true
        let same = input.width == columnWidth && input.fontScale == fontScale
        let texts = same ? self.texts : [:], tables = same ? self.tables : [:]
        let markdown = self.markdown, model = self.model
        let wanted = input, progress = pacer.progress, catchUps = self.catchUps
        let started = ContinuousClock.now
        Task { [weak self] in
            let prepared = await Task.detached(priority: .userInitiated) {
                TranscriptLayout.prepare(wanted, texts: texts, markdown: markdown, tables: tables)
            }.value
            guard let self else { return }
            self.building = false
            let built = Perf.milliseconds(since: started)
            if catchUps != self.catchUps {
            } else if self.model === model, prepared.width == self.requestedColumnWidth, prepared.fontScale == (self.leading ?? Theme.fontScale) {
                let applied = ContinuousClock.now
                if let leading = self.leading {
                    self.leading = nil
                    self.showingLead = true
                    FontScale.shared.show(leading)
                    self.showingLead = false
                }
                self.apply(self.withSent(prepared), initial: false)
                let main = Perf.milliseconds(since: applied)
                if let progress {
                    self.gauge.shown(progress.id, out: progress.out, waiting: progress.waiting, build: built, main: main, rows: self.rows.count)
                }
                if copied + main > 4 || built > 50 {
                    Perf.log.info("transcript update rows=\(prepared.rows.count) items=\(wanted.items.count) input=\(copied, format: .fixed(precision: 1)) build=\(built, format: .fixed(precision: 1)) main=\(main, format: .fixed(precision: 1))")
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

    private func catchUp() {
        owesBuild = false
        guard model != nil, !rows.isEmpty, !waitingForWidth, requestedColumnWidth == columnWidth, Theme.fontScale == fontScale else { return scheduleBuild() }
        let started = ContinuousClock.now
        pacer.showAll()
        guard let input = input() else { return }
        catchUps += 1
        let prepared = TranscriptLayout.prepare(input, texts: texts, markdown: markdown, tables: tables)
        apply(withSent(prepared), initial: false)
        Perf.log.info("transcript caught up rows=\(prepared.rows.count) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 1))")
    }

    /// A message just sent from here shows at once, at the foot of the rows as they are, made here on
    /// the main thread: the build of the whole conversation, which follows, took a quarter of a second
    /// on the phone as a message went, and the words waited in the composer for it (2026-12-14).
    private func showSent(_ id: String) {
        guard let model, let item = model.items[id], let last = rows.last, !waitingForWidth, !ownTurnsOnly, leading == nil,
              requestedColumnWidth == columnWidth, fontScale == Theme.fontScale,
              !model.turns.values.contains(where: \.isQueued),
              let row = TranscriptBuilder.sentRow(item, after: last) else { return }
        sent.append((row, model.revision))
        var shown = PreparedLayout(rows: rows, rowIndexes: rowIndexes, sections: rowSections, sectionHeights: model.heights, heights: heights, places: rowPlaces, texts: texts, tables: tables, markdown: markdown,
                                   width: columnWidth, fontScale: fontScale, revision: shownRevision)
        shown.path = pacer.path
        apply(TranscriptLayout.adding(row, to: shown, opened: model.openedBlocks, scope: imageScope), initial: false)
    }

    private func withSent(_ prepared: PreparedLayout) -> PreparedLayout {
        sent.removeAll { $0.revision <= prepared.revision }
        guard let model else { return prepared }
        return sent.reduce(prepared) { prepared, sent in
            guard model.items[sent.row.id] != nil || model.recordOf[sent.row.id] != nil else { return prepared }
            return TranscriptLayout.adding(sent.row, to: prepared, opened: model.openedBlocks, scope: imageScope)
        }
    }

    /// A build's rows and what was measured for them.
    func keep(_ prepared: PreparedLayout) {
        shownRevision = prepared.revision
        rows = prepared.rows
        rowIndexes = prepared.rowIndexes
        rowSections = prepared.sections
        rowPlaces = prepared.places
        if !ownTurnsOnly { model?.heights = prepared.sectionHeights }
        texts = prepared.texts
        tables = prepared.tables
        markdown = prepared.markdown
        heights = prepared.heights
    }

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
        if !ownTurnsOnly { model?.heights.set(width: width, scale: fontScale) }
        texts = [:]
        tables = [:]
        heights = [:]
        rowPlaces.heights = []
    }

    func index(of id: String) -> Int? { rowIndexes[id] }

    func spot(of place: OnScreen) -> (index: Int, offset: CGFloat)? {
        for row in place.rows {
            if let index = index(of: row.id) { return (index, row.offset) }
        }
        if let section = place.section, let found = spot(inSection: section.start, share: section.share) { return found }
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
        let first = ended.min { $0.position < $1.position }
        guard !askUnread(before: first), let turn = first, var index = rows.firstIndex(where: { $0.turnId == turn.id }) else { return nil }
        while index + 1 < rows.count, rows[index + 1].turnId == turn.id, case .user = rows[index].content { index += 1 }
        return index
    }

    /// The first answer not read may be in a section further up: unless a turn read already is here
    /// above it with nothing missing between, the Host says where it is, once. True while it is asked.
    private func askUnread(before turn: Turn?) -> Bool {
        guard let model, let host, let unread = model.unread, host.offers("conversation.place"), host.isConnected else { return false }
        func start(_ turn: Turn) -> Int? { model.records.sections(of: turn.id).map { model.records.outline[$0.lowerBound].start } }
        let reached = turn.flatMap(start) ?? .max
        guard let space = model.records.layout.spaces.last(where: { $0.start < reached }) else { return false }
        if unreadAsked == unread.until { return revealing != nil || askingUnread }
        if let after = unread.after, model.turns.values.contains(where: { read in
            read.position < turn?.position ?? .max && TimeText.date(read.completedAt).map { $0 <= after } ?? false && start(read).map { $0 >= space.end } ?? false
        }) { return false }
        unreadAsked = unread.until
        askingUnread = true
        Task { [weak self] in
            let place = await host.firstUnread(in: model)
            guard let self, self.model === model else { return }
            self.askingUnread = false
            guard let start = place?.start, model.unread != nil else { return self.scheduleBuild() }
            self.reveal(start) { [weak self] in self?.scheduleBuild() }
        }
        return true
    }

    var rowHeights: [CGFloat] {
        if rowPlaces.heights.count != rows.count || rowPlaces.scale != pixelScale { rowPlaces.set(rows.map(height(of:)), scale: pixelScale) }
        return rowPlaces.heights
    }

    /// A built row's height on whole pixels; only rows after the column width changes are measured
    /// here on the main thread.
    func height(of row: TranscriptRow) -> CGFloat {
        if let height = heights[row.id] { return onPixels(height) }
        if case .space(let blank) = row.content, let model, let index = model.records.index(at: blank.start) {
            let height = model.heights.height(of: model.records.outline[index], open: blank.open, folds: host?.conversations[model.id]?.isCoordinator == true)
            heights[row.id] = height
            return onPixels(height)
        }
        let height = Theme.gap(row.gap) + TranscriptLayout.contentHeight(row, width: columnWidth, text: text(row), opened: model?.openedBlocks ?? [],
                                                                        scope: imageScope, measurer: measurer)
        heights[row.id] = height
        return onPixels(height)
    }

    func onPixels(_ height: CGFloat) -> CGFloat { TranscriptLayout.onPixels(height, scale: pixelScale) }

    func isFolded(_ row: TranscriptRow) -> Bool { TranscriptLayout.isFolded(row, opened: model?.openedBlocks ?? [], text: texts[row.id]) }

    /// The row's attributed text and size, from the build, else measured now.
    func text(_ row: TranscriptRow) -> MeasuredText? {
        if let measured = texts[row.id], measured.shows(row) { return measured }
        let measured = TranscriptLayout.text(for: row, width: columnWidth, cached: nil, measurer: measurer)
        texts[row.id] = measured
        return measured
    }

    func toggle(step id: String, row: String? = nil) {
        guard let model else { return }
        hold(row ?? id)
        model.toggle(step: id)
        guard model.openedSteps.contains(id) else { return }
        host?.fetchFull(id, in: model)
        host?.fetchInner(of: id, in: model)
    }

    func toggleTurn(_ id: String, row: String) {
        hold(row)
        model?.toggle(turn: id)
    }

    func openBlock(_ id: String) {
        hold(id)
        model?.open(block: id)
    }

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

    func fold(relayed id: String) {
        guard let model else { return }
        hold("from:\(id)", inSight: true)
        model.toggle(step: id)
    }

    private func hold(_ row: String, inSight: Bool = false) {
        clicked = (row, (model?.revision ?? 0) + 1, inSight)
    }

    /// Items whose words change between languages in the next build: their rows are rewritten in
    /// place rather than swapped (`rewriting` is read by each app's transcript as it applies).
    var rewriting: Set<String> = []
    /// What came back of a translation some of whose requests failed, by item: the answer shows as
    /// written again, and the next tap asks only for the rest.
    var partial: [String: (text: String, translated: [Int: String])] = [:]

    func answerText(_ itemId: String) -> String? {
        if let turnId = TranscriptBuilder.alertTurn(of: itemId) { return model?.turns[turnId]?.alert }
        return model?.items[itemId]?.text
    }

    func branch(turnId: String) {
        guard let app, let host, let model, rows.contains(where: { $0.turnId == turnId }) else { return }
        let message = asked(in: turnId)
        app.branch(MessageTarget(host: host.id, conversationId: model.id, turnId: turnId, text: message?.text ?? "", attachments: message?.attachments ?? []))
    }

    func openConversation(_ id: String) {
        guard let app, let host else { return }
        app.selection = .conversation(host: host.id, id: id)
    }

    private func asked(in turnId: String) -> (text: String, attachments: [AttachmentRef])? {
        if let row = rows.first(where: { $0.turnId == turnId }), case .user(let message) = row.content { return (message.text, message.attachments) }
        guard let model, let range = model.records.sections(of: turnId), !model.records.held.contains(model.records.outline[range.lowerBound].start),
              let message = model.items.values.filter({ $0.turnId == turnId && $0.kind == "user" && $0.parentId == nil && !$0.deleted }).min(by: { $0.position < $1.position }) else { return nil }
        return (message.text, AttachmentRef.list(message.data["attachments"]))
    }

    /// A failed turn's message, to send again from there: while the conversation is idle, and not
    /// in a subagent's, which is only read.
    func retryTarget(turnId: String?) -> MessageTarget? {
        guard let turnId, let host, let model, !model.readOnly, host.conversations[model.id]?.status == .idle,
              let message = asked(in: turnId) else { return nil }
        return MessageTarget(host: host.id, conversationId: model.id, turnId: turnId, text: message.text, attachments: message.attachments)
    }

    var imageScope: String { "\(host?.id ?? "")|\(model?.id ?? "")" }
}
