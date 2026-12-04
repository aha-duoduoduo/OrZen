import Foundation
import Observation
import OrZenKit

/// One conversation's records on this device: what `conversation.watch` and later changes sent.
/// The transcript listens for changes, coalesced to one notification per run of the main loop.
@MainActor @Observable
final class ConversationModel {
    let id: String
    private(set) var items: [String: Item] = [:]
    private(set) var turns: [String: Turn] = [:]
    /// Work the Host will do for this conversation by itself, such as sending a turn on once a
    /// limit lifts.
    private(set) var tasks: [String: HostTask] = [:]
    private(set) var revision = 0
    @ObservationIgnored var seq = 0
    @ObservationIgnored var hasMoreBefore = false
    /// Where the run of records loaded here starts, what history asks before: a request still
    /// waiting from further back comes with the newest window, but the records between are not here.
    @ObservationIgnored private(set) var loadedFrom: Int?
    /// Counts the times the records were taken whole from the Host: history asked for before that
    /// does not join what came after.
    @ObservationIgnored private(set) var windows = 0
    /// History on its way, a page or all of it: one at a time.
    @ObservationIgnored var historyLoad: Task<Void, Never>?
    var loadingHistory: Bool { historyLoad != nil }
    /// The transcript reached the top of what is loaded while the rest of the history was on its
    /// way: what has arrived goes in now rather than all at the end.
    @ObservationIgnored var historyWanted = false
    /// Turns whose steps the user opened or closed.
    @ObservationIgnored var toggled: Set<String> = []
    /// Long code blocks and step outputs the user opened in full.
    @ObservationIgnored var openedBlocks: Set<String> = []
    /// Steps the user opened to see what they did.
    @ObservationIgnored var openedSteps: Set<String> = []
    /// Answers and thoughts put into Chinese on this device, by item; `showingTranslation` those
    /// shown so, `translating` those on their way.
    @ObservationIgnored var translations: [String: String] = [:]
    @ObservationIgnored var showingTranslation: Set<String> = []
    @ObservationIgnored var translating: Set<String> = []
    /// Turns a new conversation is being branched from, until the Host has made it or could not.
    @ObservationIgnored private(set) var branching: Set<String> = []
    /// Where the transcript was when the user left this conversation.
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
    /// How many times its records were taken whole or caught up on from the Host: what came that
    /// way was already there, not arriving now.
    @ObservationIgnored private(set) var catchUps = 0

    @ObservationIgnored private var listeners: [UUID: () -> Void] = [:]
    @ObservationIgnored private var notifying = false

    init(id: String) { self.id = id }

    /// What the composer can answer and ⌘↩ can allow; an extension's own buttons are pressed themselves.
    /// The requests waiting, in order, agents' and extensions': the composer asks the first, and
    /// counts them.
    var waitingRequests: [Item] {
        items.values.filter { $0.kind == "request" && $0.status == "pending" && !$0.deleted }.sorted { $0.position < $1.position }
    }
    /// The first of them when an agent asked it: what words written in the composer reply to, and
    /// ⌘↩ allows.
    var pendingRequest: Item? { waitingRequests.first.flatMap { $0.isAgentRequest ? $0 : nil } }
    var firstPosition: Int? { loadedFrom ?? items.values.filter { !Self.isSending($0.id) }.map(\.position).min() }

    /// The model its latest turn in this Harness ran, as the agent resolved it: what an agent's
    /// own default turned out to be.
    func lastModel(harness: String) -> String? {
        turns.values.filter { $0.model != nil && $0.agent == harness }.max { $0.position < $1.position }?.model
    }

    func listen(_ action: @escaping () -> Void) -> UUID {
        let id = UUID()
        listeners[id] = action
        return id
    }
    func stopListening(_ id: UUID) { listeners[id] = nil }

    func restore(_ snapshot: SnapshotStore.ConversationSnapshot) {
        guard items.isEmpty else { return }
        items = Dictionary(snapshot.items.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        turns = Dictionary(snapshot.turns.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        tasks = Dictionary((snapshot.tasks ?? []).map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        seq = snapshot.seq
        hasMoreBefore = snapshot.hasMoreBefore
        loadedFrom = snapshot.items.map(\.position).min()
        scrollAnchor = snapshot.scrollAnchor
        changed()
    }

    /// Its copy for this device, as it is now: made later and off the main thread, once for a
    /// burst of changes (`SnapshotStore`); taking the records is only taking their dictionaries.
    var snapshot: @Sendable () -> SnapshotStore.ConversationSnapshot {
        let items = items, turns = turns, tasks = tasks, seq = seq, hasMoreBefore = hasMoreBefore, loadedFrom = loadedFrom
        let scrollAnchor = scrollAnchor
        return {
            Self.snapshot(items: items, turns: turns, tasks: tasks, seq: seq, hasMoreBefore: hasMoreBefore, loadedFrom: loadedFrom,
                          scrollAnchor: scrollAnchor)
        }
    }

    nonisolated private static func snapshot(items: [String: Item], turns: [String: Turn], tasks: [String: HostTask], seq: Int,
                                             hasMoreBefore: Bool, loadedFrom: Int?, scrollAnchor: ScrollAnchor?) -> SnapshotStore.ConversationSnapshot {
        // The newest 300 items are enough to open instantly; older ones come from history. A place
        // kept further up keeps the items from its turn on (at most 2,000), so it opens there again.
        let sorted = items.values.filter { !isSending($0.id) && $0.position >= (loadedFrom ?? .min) }.sorted { $0.position < $1.position }
        var count = 300
        if let anchor = scrollAnchor, !anchor.atBottom, let turn = anchor.turnId,
           let first = sorted.firstIndex(where: { $0.turnId == turn }) {
            count = min(2000, max(count, sorted.count - first))
        }
        let recent = sorted.suffix(count)
        let kept = Set(recent.compactMap(\.turnId))
        // Turns waiting in the queue have no items yet, and work the Host will do by itself, such
        // as going on once a limit lifts, is only sent again when it changes.
        return .init(seq: seq, hasMoreBefore: hasMoreBefore || recent.count < sorted.count, items: Array(recent),
                     turns: turns.values.filter { kept.contains($0.id) || $0.isQueued },
                     tasks: tasks.values.filter { $0.status == "scheduled" || $0.status == "running" }, scrollAnchor: scrollAnchor)
    }

    func replace(with watch: WatchResult) {
        catchUps += 1
        if watch.mode == "delta" {
            merge(items: watch.items + (watch.requests ?? []), turns: watch.turns, tasks: watch.tasks ?? [], seq: watch.seq)
            return
        }
        // The window was read off the main thread: changes that came meanwhile are newer, and stay.
        let since = watch.seq
        var nextItems = Dictionary((watch.items + (watch.requests ?? [])).map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for item in items.values where Self.isSending(item.id) || item.seq > since || (nextItems[item.id].map { item.seq > $0.seq } ?? false) {
            nextItems[item.id] = item
        }
        var nextTurns = Dictionary(watch.turns.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for turn in turns.values where turn.seq > since || (nextTurns[turn.id].map { turn.seq > $0.seq } ?? false) { nextTurns[turn.id] = turn }
        var nextTasks = Dictionary((watch.tasks ?? []).map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        for task in tasks.values where (task.seq ?? 0) > since { nextTasks[task.id] = task }
        items = nextItems
        recorded(watch.items)
        turns = nextTurns
        tasks = nextTasks
        seq = max(seq, since)
        hasMoreBefore = watch.hasMoreBefore ?? false
        loadedFrom = watch.items.map(\.position).min()
        windows += 1
        changed()
    }

    func merge(items newItems: [Item], turns newTurns: [Turn], tasks newTasks: [HostTask] = [], seq newSeq: Int) {
        guard !newItems.isEmpty || !newTurns.isEmpty || !newTasks.isEmpty else { seq = max(seq, newSeq); return }
        // A record older than the one here came the long way round, a subscription's answer read
        // after the changes behind it: the newer one stays.
        for task in newTasks where (tasks[task.id]?.seq ?? 0) <= (task.seq ?? .max) { tasks[task.id] = task }
        for item in newItems {
            guard let current = items[item.id] else {
                items[item.id] = item
                continue
            }
            guard current.seq <= item.seq else { continue }
            // A streamed reply can be ahead of the stored record; keep the longer text until it catches up.
            if item.status == "running", current.text.utf16.count > item.text.utf16.count, current.text.hasPrefix(item.text),
               case .object(var data) = item.data {
                var incoming = item
                data["text"] = .string(current.text)
                incoming.data = .object(data)
                items[item.id] = incoming
            } else {
                items[item.id] = item
            }
        }
        recorded(newItems)
        for turn in newTurns where (turns[turn.id]?.seq ?? .min) <= turn.seq { turns[turn.id] = turn }
        seq = max(seq, newSeq)
        changed()
    }

    // MARK: A message on its way

    /// A message sent from here shows at once, as the last of the conversation, until the Host's
    /// record of it arrives (`recorded`) or it did not go (`dropSending`). Its id, which its row
    /// has meanwhile.
    func showSending(_ text: String, attachments: [AttachmentRef]) -> String {
        let id = Self.sendingPrefix + UUID().uuidString
        let files: [JSONValue] = attachments.map { .object(["id": .string($0.id), "name": .string($0.name), "mimeType": .string($0.mimeType), "size": .number(Double($0.size))]) }
        let position = (items.values.map(\.position).max() ?? 0) + 1
        items[id] = Item(id: id, conversationId: self.id, turnId: id, position: position, kind: "user", status: "completed",
                         data: .object(["text": .string(text), "attachments": .array(files)]))
        changed()
        return id
    }

    func dropSending(_ id: String) {
        guard items.removeValue(forKey: id) != nil else { return }
        changed()
    }

    nonisolated private static let sendingPrefix = "sending:"
    nonisolated static func isSending(_ id: String) -> Bool { id.hasPrefix(sendingPrefix) }

    /// The record that took a message's place, by the id it showed by while it went: a flight to
    /// it finds it, also when the record came before the message's row was ever shown.
    @ObservationIgnored private(set) var recordOf: [String: String] = [:]

    /// The Host's records of messages sent from here take their place.
    private func recorded(_ arrived: [Item]) {
        for item in arrived where item.kind == "user" {
            if let local = items.values.first(where: { Self.isSending($0.id) && $0.text == item.text }) {
                items[local.id] = nil
                recordOf[local.id] = item.id
            }
        }
    }

    /// The task waiting to send the last turn on by itself.
    var pendingResume: HostTask? {
        tasks.values.filter { $0.kind.hasSuffix(".resume") && $0.status == "scheduled" }.min { ($0.dueAt ?? 0) < ($1.dueAt ?? 0) }
    }

    func prepend(history: HistoryResult) {
        prepend(history.items, turns: history.turns, hasMoreBefore: history.hasMoreBefore)
    }

    /// Older items and their turns, all at once: one rebuild of the transcript, one change of the
    /// scroller. What is here already is as new or newer.
    func prepend(_ older: [Item], turns olderTurns: [Turn], hasMoreBefore more: Bool) {
        for item in older where items[item.id] == nil { items[item.id] = item }
        for turn in olderTurns where turns[turn.id] == nil { turns[turn.id] = turn }
        if let first = older.map(\.position).min() { loadedFrom = min(loadedFrom ?? first, first) }
        hasMoreBefore = more
        changed()
    }

    /// Streamed text. `offset` counts UTF-16 units, as the Host's JavaScript strings do; a piece
    /// that does not continue the local text waits for the next stored record.
    func apply(_ delta: Delta) {
        guard var item = items[delta.itemId], case .object(var data) = item.data else { return }
        let text = data["text"]?.string ?? ""
        guard text.utf16.count == delta.offset else { return }
        data["text"] = .string(text + delta.text)
        item.data = .object(data)
        items[delta.itemId] = item
        changed()
    }

    /// These records in place of what it held: a subagent's, taken from its conversation.
    func show(items newItems: [Item], turns newTurns: [Turn]) {
        let nextItems = Dictionary(newItems.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let nextTurns = Dictionary(newTurns.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        guard nextItems != items || nextTurns != turns else { return }
        items = nextItems
        turns = nextTurns
        changed()
    }

    /// An item fetched whole: unless a newer record of it came meanwhile.
    func replaceItem(_ item: Item) {
        guard (items[item.id]?.seq ?? .min) <= item.seq else { return }
        items[item.id] = item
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

    /// Nothing came back: the item shows its own words again.
    func dropTranslation(_ id: String) {
        translations[id] = nil
        showingTranslation.remove(id)
        changed()
    }

    /// Opened from the notice of an ended turn, last read at `readAt`. A transcript already showing
    /// it is told too, to go there.
    func readFrom(_ readAt: String?) {
        unread = (TimeText.date(readAt), Date())
        changed()
    }

    /// Gone to, or the reader scrolled first, or left.
    func dropUnread() { unread = nil }

    /// Between an item's translation and its own words.
    func flipTranslation(_ id: String) {
        if showingTranslation.contains(id) { showingTranslation.remove(id) } else { showingTranslation.insert(id) }
        changed()
    }

    private func changed() {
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

/// A scroll position kept by row, so it survives rows being added above or below. It is saved
/// with the local copy, so a conversation opens where it was left after it leaves memory too.
struct ScrollAnchor: Codable, Sendable {
    var rowId: String
    var turnId: String?
    var offset: CGFloat
    var atBottom: Bool
}

extension Conversation {
    /// A turn runs, also while a card waits inside it. A question the agent did not wait for, or an
    /// extension's card (asked in no turn, such as the login reminder in the machine's own
    /// conversation), keeps the conversation waiting with nothing running.
    @MainActor func isRunning(in model: ConversationModel?) -> Bool {
        guard status != .idle else { return false }
        guard status == .waiting, let model else { return true }
        if let request = model.pendingRequest, request.turnId != nil, request.data["asMessage"]?.bool != true { return true }
        return model.turns.values.contains { $0.status == "running" }
    }
}
