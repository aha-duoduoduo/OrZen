import Foundation
import Observation
import OrZenKit

@MainActor @Observable
final class ConversationModel {
    let id: String
    private(set) var records = HeldRecords()
    var items: [String: Item] { records.items }
    var turns: [String: Turn] { records.turns }
    private(set) var agents: [String: Item] = [:]
    private(set) var agentsSaid: [String: Item] = [:]
    @ObservationIgnored private(set) var agentsListed = false
    @ObservationIgnored var heights = SectionHeights()
    /// What was sent before the sections at the end that are here, newest first, as far back as it
    /// was asked for (`HostModel.promptsSent`).
    @ObservationIgnored var sentBefore: [PromptsResult.Prompt] = []
    @ObservationIgnored var fetchingSections = false
    @ObservationIgnored var fetchingOutline = false
    @ObservationIgnored var sectionGaps: [Int: Int] = [:]
    static let maxSectionGaps = 3

    func canFetchSection(_ start: Int) -> Bool {
        let gaps = sectionGaps[start] ?? 0
        return gaps < Self.maxSectionGaps && !(gaps > 0 && fetchingOutline)
    }
    private(set) var tasks: [String: HostTask] = [:]
    private(set) var revision = 0
    private(set) var wordsOf: String?
    private(set) var otherRevision = 0
    @ObservationIgnored private(set) var seq = 0
    @ObservationIgnored private var isBehind = true
    /// What came lately is awaited longer than the eye takes for at once, or did not come.
    private(set) var awaiting = false
    @ObservationIgnored private var waiting: Task<Void, Never>?
    @ObservationIgnored var hasMoreBefore = false
    @ObservationIgnored private(set) var loadedFrom: Int?
    @ObservationIgnored private(set) var windows = 0
    @ObservationIgnored var historyLoad: Task<Void, Never>?
    var loadingHistory: Bool { historyLoad != nil }
    /// The transcript reached the top of what is loaded while the rest of the history was on its
    /// way: what has arrived goes in now rather than all at the end.
    @ObservationIgnored var historyWanted = false
    @ObservationIgnored var toggled: Set<String> = []
    @ObservationIgnored var openedBlocks: Set<String> = []
    @ObservationIgnored var openedSteps: Set<String> = []
    @ObservationIgnored var translations: [String: String] = [:]
    @ObservationIgnored var showingTranslation: Set<String> = []
    @ObservationIgnored var translating: Set<String> = []
    @ObservationIgnored private(set) var branching: Set<String> = []
    @ObservationIgnored private(set) var edited: [String: EditedMessage] = [:]
    @ObservationIgnored var scrollAnchor: ScrollAnchor?
    /// Opened from the notice of an ended turn: reading starts at the first answer that ended
    /// after the last read (`after`, nil when never read) and by the time the notice was opened
    /// (`until`), so one ending later is never gone to (`TranscriptRows.unreadRow`).
    @ObservationIgnored private(set) var unread: (after: Date?, until: Date)?
    /// Opened from a notification or a banner: the transcript shows everything at once, the answer
    /// on its way too, rather than letting it out (`StreamPacer`).
    @ObservationIgnored var openedByNotice = false
    /// An agent's own subagent read as a conversation (`SubagentStep`): its records are its
    /// conversation's, so nothing in it is sent again, edited or branched.
    @ObservationIgnored var readOnly = false
    @ObservationIgnored private(set) var catchUps = 0

    @ObservationIgnored private var listeners: [UUID: () -> Void] = [:]
    @ObservationIgnored private var sentListeners: [UUID: (String) -> Void] = [:]
    /// What would otherwise be looked for among all the records, ten thousand in a long conversation,
    /// several times as a message goes: the requests and the messages on their way, by id, and how
    /// far the positions go.
    @ObservationIgnored private var requestIds: Set<String> = []
    @ObservationIgnored private var sendingIds: Set<String> = []
    @ObservationIgnored private var lastPosition = 0
    @ObservationIgnored private(set) var lastStoredPosition = 0
    @ObservationIgnored private var modelTurns: [String: String] = [:]
    @ObservationIgnored private var notifying = false

    init(id: String) { self.id = id }

    var waitingRequests: [Item] {
        let items = items
        return requestIds.compactMap { items[$0] }.filter { $0.status == "pending" && !$0.deleted }.sorted { $0.position < $1.position }
    }
    var pendingRequest: Item? { waitingRequests.first.flatMap { $0.isAgentRequest ? $0 : nil } }
    var firstPosition: Int? { loadedFrom ?? items.values.filter { !Self.isSending($0.id) }.map(\.position).min() }

    func lastModel(harness: String) -> String? {
        let turns = turns
        if let id = modelTurns[harness], let model = turns[id]?.model { return model }
        return turns.values.filter { $0.model != nil && $0.agent == harness }.max { $0.position < $1.position }?.model
            ?? records.outline.last { $0.agent == harness && $0.model != nil }?.model
    }

    func listen(sent: ((String) -> Void)? = nil, _ action: @escaping () -> Void) -> UUID {
        let id = UUID()
        listeners[id] = action
        sentListeners[id] = sent
        return id
    }
    func stopListening(_ id: UUID) {
        listeners[id] = nil
        sentListeners[id] = nil
        kept[id] = nil
    }

    @ObservationIgnored private var kept: [UUID: Set<Int>] = [:]

    func keep(_ starts: Set<Int>, for listener: UUID?, besides: Bool = false) {
        guard let listener, listeners[listener] != nil else { return }
        kept[listener] = besides ? starts.union(kept[listener] ?? []) : starts
    }

    var sectionsNotKept: Set<Int> {
        kept.values.reduce(records.held.subtracting(records.lastSections(holding: 80))) { $0.subtracting($1) }
    }

    private func noted(turns records: some Sequence<Turn>) {
        if !edited.isEmpty { for turn in records where turn.isReverted { edited[turn.id] = nil } }
        for turn in records where turn.model != nil {
            guard let agent = turn.agent, (modelTurns[agent].flatMap { turns[$0]?.position } ?? .min) <= turn.position else { continue }
            modelTurns[agent] = turn.id
        }
    }

    private func noted(_ records: some Sequence<Item>) {
        for item in records {
            if item.kind == "request" { requestIds.insert(item.id) }
            if item.kind == "subagent", item.parentId == nil, (agents[item.id]?.seq ?? .min) <= item.seq { agents[item.id] = item }
            if item.kind == "assistant", !item.deleted, let step = item.parentId, (agentsSaid[step]?.position ?? .min) <= item.position { agentsSaid[step] = item }
            lastPosition = max(lastPosition, item.position)
            if !Self.isSending(item.id) { lastStoredPosition = max(lastStoredPosition, item.position) }
        }
    }

    func restore(_ snapshot: SnapshotStore.ConversationSnapshot) {
        guard items.isEmpty else { return }
        if let outline = snapshot.outline {
            records.install(outline, snapshot.sections ?? [], turns: snapshot.turns, since: 0)
            for item in snapshot.items { records.merge(items: [item], turns: []) }
            heights = snapshot.heights ?? SectionHeights()
        } else {
            records.replace(items: snapshot.items, turns: snapshot.turns)
            loadedFrom = snapshot.items.map(\.position).min()
        }
        noted(Array(items.values))
        noted(turns: snapshot.turns)
        tasks = Dictionary((snapshot.tasks ?? []).map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        seq = snapshot.seq
        hasMoreBefore = snapshot.hasMoreBefore
        scrollAnchor = snapshot.scrollAnchor
        changed()
    }

    /// Its copy for this device, as it is now: made later and off the main thread, once for a
    /// burst of changes (`SnapshotStore`); taking the records is only taking their dictionaries.
    var snapshot: @Sendable () -> SnapshotStore.ConversationSnapshot {
        let records = records, tasks = tasks, seq = seq, hasMoreBefore = hasMoreBefore, loadedFrom = loadedFrom
        let scrollAnchor = scrollAnchor, heights = heights
        return {
            Self.snapshot(records, tasks: tasks, seq: seq, hasMoreBefore: hasMoreBefore, loadedFrom: loadedFrom, scrollAnchor: scrollAnchor, heights: heights)
        }
    }

    nonisolated private static func snapshot(_ records: HeldRecords, tasks: [String: HostTask], seq: Int, hasMoreBefore: Bool, loadedFrom: Int?,
                                             scrollAnchor: ScrollAnchor?, heights: SectionHeights) -> SnapshotStore.ConversationSnapshot {
        let waiting = tasks.values.filter { $0.status == "scheduled" || $0.status == "running" }
        let open = records.turns.values.filter { $0.isQueued || $0.isRunning }
        if records.isSectioned {
            var kept = Set(records.lastSections(holding: 80))
            if let anchor = scrollAnchor, !anchor.atBottom {
                let place = anchor.section ?? anchor.turnId.flatMap { records.sections(of: $0) }.map { records.outline[$0.lowerBound].start }
                if let index = place.flatMap({ records.index(at: $0) }) {
                    kept.formUnion(records.outline[max(0, index - 1)...min(records.outline.count - 1, index + 1)].map(\.start))
                }
            }
            return .init(seq: seq, hasMoreBefore: false, items: [], turns: Array(open), tasks: Array(waiting), scrollAnchor: scrollAnchor,
                         outline: SectionOutline(epoch: records.epoch, seq: records.outlineSeq, keep: 0, sections: records.outline),
                         sections: kept.sorted().compactMap { records.content(of: $0, without: isSending) }, heights: heights)
        }
        // From a Host that does not cut conversations, the newest 300 items are enough to open
        // instantly. A place kept further up keeps the items from its turn on (at most 2,000).
        let sorted = records.items.values.filter { !isSending($0.id) && $0.position >= (loadedFrom ?? .min) }.sorted { $0.position < $1.position }
        var count = 300
        if let anchor = scrollAnchor, !anchor.atBottom, let turn = anchor.turnId,
           let first = sorted.firstIndex(where: { $0.turnId == turn }) {
            count = min(2000, max(count, sorted.count - first))
        }
        let recent = sorted.suffix(count)
        let inside = Set(recent.compactMap(\.turnId))
        return .init(seq: seq, hasMoreBefore: hasMoreBefore || recent.count < sorted.count, items: Array(recent),
                     turns: records.turns.values.filter { inside.contains($0.id) || $0.isQueued }, tasks: Array(waiting), scrollAnchor: scrollAnchor)
    }

    /// What came since `seq` is being asked for: changes may arrive before the answer.
    func willCatchUp() {
        isBehind = true
        awaitNews()
    }

    func awaitNews() {
        guard waiting == nil, !awaiting else { return }
        waiting = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard !Task.isCancelled, let self else { return }
            waiting = nil
            awaiting = true
        }
    }

    func newsFailed() {
        stopAwaiting()
        awaiting = true
    }

    func stopAwaiting() {
        waiting?.cancel()
        waiting = nil
        if awaiting { awaiting = false }
    }

    /// `fresh`: sections on screen that changed since the records here, fetched with the window so
    /// that they do not go blank meanwhile.
    func replace(with watch: WatchResult, fresh: [SectionContent] = []) {
        stopAwaiting()
        // Returning to a conversation, its subscription's answer often brings nothing new. Counted
        // as a catch-up and a change, it built the whole transcript again just after the first
        // frame, which scale-check took for a stale return, and the next words of an answer showed
        // at once instead of paced (2026-12-17).
        if watch.mode == "delta", watch.items.isEmpty, watch.requests?.isEmpty ?? true, watch.turns.isEmpty, watch.tasks?.isEmpty ?? true,
           watch.outline.map(holds) ?? true {
            isBehind = false
            seq = max(seq, watch.seq)
            return
        }
        catchUps += 1
        isBehind = false
        if watch.mode == "delta" {
            merge(items: watch.items + (watch.requests ?? []), turns: watch.turns, tasks: watch.tasks ?? [], seq: watch.seq)
            if let outline = watch.outline { cut(outline) }
            return
        }
        // The window was read off the main thread: changes that came meanwhile are newer, and stay.
        let since = watch.seq
        var nextTasks = Dictionary((watch.tasks ?? []).map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for task in tasks.values where (task.seq ?? 0) > since { nextTasks[task.id] = task }
        tasks = nextTasks
        let arrived = watch.items + (watch.sections ?? []).flatMap(\.items) + (watch.requests ?? [])
        if let outline = watch.outline {
            records.install(outline, (watch.sections ?? []) + fresh, turns: watch.turns, since: seq)
            records.merge(items: watch.requests ?? [], turns: [])
            sectionGaps = [:]
            hasMoreBefore = false
            loadedFrom = nil
        } else {
            records.renew(items: watch.items + (watch.requests ?? []), turns: watch.turns, since: since)
            sectionGaps = [:]
            hasMoreBefore = watch.hasMoreBefore ?? false
            loadedFrom = watch.items.map(\.position).min()
        }
        noted(arrived)
        recorded(arrived)
        noted(turns: watch.turns)
        seq = max(seq, since)
        windows += 1
        changed()
    }

    func merge(items newItems: [Item], turns newTurns: [Turn], tasks newTasks: [HostTask] = [], seq newSeq: Int) {
        if !isBehind { seq = max(seq, newSeq) }
        guard !newItems.isEmpty || !newTurns.isEmpty || !newTasks.isEmpty else { return }
        // A record older than the one here came the long way round, a subscription's answer read
        // after the changes behind it: the newer one stays.
        for task in newTasks where (tasks[task.id]?.seq ?? 0) <= (task.seq ?? .max) { tasks[task.id] = task }
        noted(newItems)
        records.merge(items: newItems, turns: newTurns)
        recorded(newItems)
        noted(turns: newTurns)
        changed()
    }

    var known: JSONValue { ["epoch": .string(records.epoch), "since": .number(Double(records.outlineSeq))] }

    func markOutlineStale() { records.markStale() }

    /// Already held as `outline` describes it: nothing to change.
    private func holds(_ outline: SectionOutline) -> Bool {
        records.alreadyHolds(outline) && !hasMoreBefore && loadedFrom == nil
    }

    func cut(_ outline: SectionOutline) {
        if holds(outline) { return }
        let beforeEpoch = records.epoch
        let beforeSeqs: [Int: Int] = sectionGaps.isEmpty ? [:] : Dictionary(uniqueKeysWithValues: sectionGaps.keys.compactMap { start in
            records.index(at: start).flatMap { records.outline[$0].start == start ? (start, records.outline[$0].seq) : nil }
        })
        records.update(outline)
        if !sectionGaps.isEmpty {
            if records.epoch != beforeEpoch {
                sectionGaps = [:]
            } else {
                sectionGaps = sectionGaps.filter { start, _ in
                    guard let previous = beforeSeqs[start], let index = records.index(at: start), records.outline[index].start == start else { return false }
                    return records.outline[index].seq == previous
                }
            }
        }
        hasMoreBefore = false
        loadedFrom = nil
        changed()
    }

    func take(_ sections: [SectionContent], epoch: String, seq: Int) {
        records.take(sections, epoch: epoch, seq: seq)
        noted(sections.flatMap(\.items))
        noted(turns: sections.flatMap(\.turns))
        changed()
    }

    func drop(_ starts: Set<Int>) {
        records.drop(starts)
        #if ORZEN_TEST_HOOKS
        ScaleProbe.letGo(starts, of: id)
        #endif
        requestIds = requestIds.filter { items[$0] != nil }
        changed()
    }

    func take(agents listed: [SubagentsResult.Entry]) {
        for entry in listed {
            if (agents[entry.item.id]?.seq ?? .min) <= entry.item.seq { agents[entry.item.id] = entry.item }
            if let said = entry.said, (agentsSaid[entry.item.id]?.position ?? .min) <= said.position { agentsSaid[entry.item.id] = said }
        }
        agentsListed = true
        changed()
    }

    func pin(_ item: Item, inner: [Item]) {
        records.pin(item, inner: inner)
        noted(inner)
        changed()
    }

    func unpin(_ id: String) {
        records.unpin(id)
        changed()
    }

    func take(inner: [Item], of id: String) {
        records.take(inner: inner, of: id)
        noted(inner)
        changed()
    }

    /// A message sent from here shows at once, as the last of the conversation, until the Host's
    /// record of it arrives (`recorded`) or it did not go (`dropSending`). Its id, which its row
    /// has meanwhile.
    func showSending(_ text: String, attachments: [AttachmentRef]) -> String {
        let id = Self.sendingPrefix + UUID().uuidString
        let files: [JSONValue] = attachments.map { .object(["id": .string($0.id), "name": .string($0.name), "mimeType": .string($0.mimeType), "size": .number(Double($0.size))]) }
        lastPosition += 1
        sendingIds.insert(id)
        records.add(local: Item(id: id, conversationId: self.id, turnId: id, position: lastPosition, kind: "user", status: "completed",
                                data: .object(["text": .string(text), "attachments": .array(files)])))
        changed()
        for listener in sentListeners.values { listener(id) }
        return id
    }

    func dropSending(_ id: String) {
        guard items[id] != nil else { return }
        records.remove(id)
        sendingIds.remove(id)
        changed()
    }

    nonisolated private static let sendingPrefix = "sending:"
    nonisolated static func isSending(_ id: String) -> Bool { id.hasPrefix(sendingPrefix) }

    /// The record that took a message's place, by the id it showed by while it went: a flight to
    /// it finds it, also when the record came before the message's row was ever shown.
    @ObservationIgnored private(set) var recordOf: [String: String] = [:]

    private func recorded(_ arrived: [Item]) {
        for item in arrived where item.kind == "user" && !sendingIds.isEmpty {
            if let local = sendingIds.compactMap({ items[$0] }).first(where: { $0.text == item.text }) {
                records.remove(local.id)
                sendingIds.remove(local.id)
                recordOf[local.id] = item.id
            }
        }
    }

    /// Whether the Host has recorded a user message with this text and attachments after `position`:
    /// a send whose connection dropped in flight may still have reached the Host, and once it shows
    /// up here the copy returned to the composer leaves so it does not wait in both places.
    func hasRecordedUser(text: String, attachmentIds: [String], after position: Int) -> Bool {
        items.values.contains { item in
            item.kind == "user" && !Self.isSending(item.id) && !item.deleted && item.position > position
                && item.text == text && AttachmentRef.list(item.data["attachments"]).map(\.id) == attachmentIds
        }
    }

    var pendingResume: HostTask? {
        tasks.values.filter { $0.kind.hasSuffix(".resume") && $0.status == "scheduled" }.min { ($0.dueAt ?? 0) < ($1.dueAt ?? 0) }
    }

    func prepend(history: HistoryResult) {
        prepend(history.items, turns: history.turns, hasMoreBefore: history.hasMoreBefore)
    }

    func prepend(_ older: [Item], turns olderTurns: [Turn], hasMoreBefore more: Bool) {
        records.prepend(items: older, turns: olderTurns)
        noted(older)
        noted(turns: olderTurns)
        if let first = older.map(\.position).min() { loadedFrom = min(loadedFrom ?? first, first) }
        hasMoreBefore = more
        changed()
    }

    /// Streamed text. `offset` counts UTF-16 units, as the Host's JavaScript strings do; a piece
    /// that does not continue the local text waits for the next stored record.
    func apply(_ delta: Delta) {
        guard var item = items[delta.itemId] ?? agentsSaid.values.first(where: { $0.id == delta.itemId }), case .object(var data) = item.data else { return }
        let text = data["text"]?.string ?? ""
        guard text.utf16.count == delta.offset else { return }
        data["text"] = .string(text + delta.text)
        item.data = .object(data)
        records.set(item)
        if let step = item.parentId, agentsSaid[step]?.id == item.id { agentsSaid[step] = item }
        changed(words: item.id)
    }

    func show(items newItems: [Item], turns newTurns: [Turn]) {
        let nextItems = Dictionary(newItems.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let nextTurns = Dictionary(newTurns.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        guard nextItems != items || nextTurns != turns else { return }
        records.replace(items: newItems, turns: newTurns)
        noted(newItems)
        noted(turns: newTurns)
        changed()
    }

    /// An item fetched whole: unless a newer record of it came meanwhile.
    func replaceItem(_ item: Item) {
        guard (items[item.id]?.seq ?? .min) <= item.seq else { return }
        records.set(item)
        noted(CollectionOfOne(item))
        changed()
    }

    func toggle(turn id: String) {
        if toggled.contains(id) { toggled.remove(id) } else { toggled.insert(id) }
        changed()
    }

    func open(block id: String) {
        openedBlocks.insert(id)
        changed()
    }

    func toggle(step id: String) {
        if openedSteps.contains(id) { openedSteps.remove(id) } else { openedSteps.insert(id) }
        changed()
    }

    /// An item's translation on its way, arrived (`text`), or failed (nil): shown once it is here.
    func translation(_ id: String, waiting: Bool, text: String? = nil) {
        if waiting { translating.insert(id) } else { translating.remove(id) }
        if let text {
            translations[id] = text
            showingTranslation.insert(id)
        }
        changed()
    }

    func branch(_ turnId: String, waiting: Bool) {
        if waiting { branching.insert(turnId) } else { branching.remove(turnId) }
        changed()
    }

    /// A turn's message shows as edited from the moment it is sent to start over from there, until
    /// the turn comes back rewound (`noted`), the message the Host recorded in its place.
    func showEdited(_ message: EditedMessage, for turnId: String) {
        edited[turnId] = message
        changed()
    }

    func edited(_ turnId: String, went: Bool) {
        guard edited[turnId] != nil else { return }
        if went { edited[turnId]?.going = false } else { edited[turnId] = nil }
        changed()
    }

    func dropTranslation(_ id: String) {
        translations[id] = nil
        showingTranslation.remove(id)
        changed()
    }

    func readFrom(_ readAt: String?) {
        unread = (TimeText.date(readAt), Date())
        changed()
    }

    func dropUnread() { unread = nil }

    func flipTranslation(_ id: String) {
        if showingTranslation.contains(id) { showingTranslation.remove(id) } else { showingTranslation.insert(id) }
        changed()
    }

    private func changed(words: String? = nil) {
        if words == nil || words != wordsOf { otherRevision = words == nil ? revision + 1 : revision }
        wordsOf = words
        revision += 1
        guard !notifying else { return }
        notifying = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.notifying = false
            for listener in self.listeners.values { listener() }
        }
    }
}

struct ScrollAnchor: Codable, Sendable {
    var rowId: String
    var turnId: String?
    var offset: CGFloat
    var atBottom: Bool
    var section: Int?
}

extension Conversation {
    @MainActor func isRunning(in model: ConversationModel?) -> Bool {
        guard status != .idle else { return false }
        guard status == .waiting, let model else { return true }
        if let request = model.pendingRequest, request.turnId != nil, request.data["asMessage"]?.bool != true { return true }
        return model.turns.values.contains { $0.status == "running" }
    }
}
