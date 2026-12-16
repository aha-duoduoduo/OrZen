import Foundation

/// The records of a conversation this device holds: those of some of its sections, the last always
/// among them, and an outline of them all. What comes from the Host goes in here; what is of a
/// section not held is only noted, and comes with it when it is fetched.
///
/// With no outline (a Host that does not cut conversations, or one not heard from yet) it is one run
/// of records from some item to the end.
public struct HeldRecords: Sendable {
    public private(set) var items: [String: Item] = [:]
    public private(set) var turns: [String: Turn] = [:]
    public private(set) var outline: [Section] = []
    public private(set) var epoch = ""
    /// The sequence number the outline is as of.
    public private(set) var outlineSeq = 0
    /// The starts of the sections held.
    public private(set) var held: Set<Int> = []
    public private(set) var layout = HeldLayout()
    /// Something changed that the outline does not tell yet: to be asked for again.
    public private(set) var isStale = false

    public mutating func markStale() { isStale = true }

    /// The section each item that has rows is in, by its start; and the items of each.
    public private(set) var place: [String: Int] = [:]
    private var members: [Int: Set<String>] = [:]
    /// Items of turns cut into parts that stand in a part not held, kept for the others, by turn.
    private var around: [String: Set<String>] = [:]
    /// Requests waiting elsewhere in the conversation, for the composer to ask: they have no rows.
    private var loose: Set<String> = []
    /// Messages sent from here that the Host has no record of yet.
    private var local: Set<String> = []
    /// Items read on a page of their own, with their steps, whether or not their section is held.
    private var pinned: Set<String> = []
    /// Items whose own steps are held too.
    private var opened: Set<String> = []
    /// Turns cut into parts: the indexes of their first and last sections.
    private var spans: [String: ClosedRange<Int>] = [:]
    /// The other turns held: the start of their section.
    private var turnHome: [String: Int] = [:]
    private var lastTurn = Int.min
    /// What changed lately in sections not held, by item and turn: one on its way may have been read
    /// before the change, and an item may come before its turn.
    private var missedItems: [String: Item] = [:]
    private var missedTurns: [String: Turn] = [:]
    /// The latest change of those no longer noted: a section read before it may lack one.
    private var forgotten = 0
    /// The last change of each section held, in itself or in what it shows of its turns' other parts.
    private var changedAt: [Int: Int] = [:]

    public init() {}

    public var isSectioned: Bool { !outline.isEmpty }
    /// How many items the last section has come to hold.
    public var tailCount: Int { outline.last.map { members[$0.start]?.count ?? 0 } ?? 0 }
    /// The items to lay out.
    public var shownItems: [Item] { loose.isEmpty ? Array(items.values) : items.values.filter { !loose.contains($0.id) } }

    // MARK: Taking what the Host sends

    /// All of it anew, as one run.
    public mutating func replace(items newItems: [Item], turns newTurns: [Turn]) {
        self = HeldRecords()
        for turn in newTurns { put(turn) }
        for item in newItems { items[item.id] = item }
    }

    /// The newest records read whole, from a Host that does not cut conversations: what came after
    /// `since` is newer, and stays, as a message on its way does.
    public mutating func renew(items newItems: [Item], turns newTurns: [Turn], since: Int) {
        let before = self
        replace(items: newItems, turns: newTurns)
        keepNewer(of: before, than: since)
    }

    private mutating func keepNewer(of before: HeldRecords, than since: Int) {
        for turn in before.turns.values.sorted(by: { $0.position < $1.position }) where turn.seq > since { put(turn) }
        for item in before.items.values.sorted(by: { $0.position < $1.position }) {
            if before.local.contains(item.id) { add(local: item) } else if item.seq > since || items[item.id].map({ item.seq > $0.seq }) ?? false { put(item) }
        }
    }

    /// The outline and the sections the conversation opens with. Of what is held, sections that
    /// have not changed after `since` stay.
    public mutating func install(_ patch: SectionOutline, _ contents: [SectionContent], turns open: [Turn] = [], since: Int) {
        let before = self
        arrange(patch, since: since)
        for turn in open { put(turn) }
        for content in contents { take(content) }
        replayMissed()
        keepNewer(of: before, than: patch.seq)
        settle()
    }

    /// What changed of the outline, for records followed all along.
    public mutating func update(_ patch: SectionOutline) {
        arrange(patch, since: .max)
        settle()
    }

    /// Whether the records here, when they are not cut yet, go back to the beginning of these
    /// sections: else they are some newest ones, and the first section they reach into is not whole.
    public func begins(_ patch: SectionOutline) -> Bool {
        guard !isSectioned, let start = patch.sections.first?.start else { return true }
        return items.values.contains { $0.parentId == nil && $0.position <= start && !loose.contains($0.id) && !local.contains($0.id) }
    }

    /// Sections asked for, read as of `seq`, unless the conversation was cut anew since or a change
    /// after that is not noted here any more. Those no longer cut so are left out.
    public mutating func take(_ contents: [SectionContent], epoch: String, seq: Int) {
        guard epoch == self.epoch, seq >= forgotten else { isStale = true; return }
        for content in contents { take(content) }
        replayMissed()
        settle()
    }

    /// Records that changed on the Host.
    public mutating func merge(items newItems: [Item], turns newTurns: [Turn]) {
        let last = lastTurn
        for turn in newTurns {
            if !isSectioned || turns[turn.id] != nil || turn.position > last || turn.isRunning || turn.isQueued {
                put(turn)
                missedTurns[turn.id] = nil
                changed(turn: turn.id, at: turn.seq)
                for item in missedItems.values.filter({ $0.turnId == turn.id }).sorted(by: { $0.position < $1.position }) { put(item) }
            } else {
                noteMissed(turn)
                isStale = true
            }
        }
        for item in newItems { put(item) }
        trimMissed()
    }

    /// Older records, in front of a run with no outline.
    public mutating func prepend(items older: [Item], turns olderTurns: [Turn]) {
        for item in older where items[item.id] == nil { items[item.id] = item }
        for turn in olderTurns where turns[turn.id] == nil { turns[turn.id] = turn }
    }

    /// An item as it reads now, from its stream or fetched whole.
    public mutating func set(_ item: Item) {
        guard items[item.id] != nil else { return }
        var item = item
        item.inner = item.inner ?? items[item.id]?.inner
        item.of = item.of ?? items[item.id]?.of
        items[item.id] = item
        if missedItems[item.id] != nil { noteMissed(item) }
    }

    /// A message sent from here, the last of the conversation until the Host's record of it comes.
    public mutating func add(local item: Item) {
        items[item.id] = item
        local.insert(item.id)
        if let tail = outline.last { put(item.id, in: tail.start) }
    }

    public mutating func remove(_ id: String) {
        items[id] = nil
        local.remove(id)
        loose.remove(id)
        missedItems[id] = nil
        if let start = place.removeValue(forKey: id) { members[start]?.remove(id) }
    }

    /// The steps inside an item.
    public mutating func take(inner: [Item], of id: String) {
        guard items[id] != nil else { return }
        opened.insert(id)
        for item in inner {
            if let parent = item.parentId { opened.insert(parent) }
            items[item.id] = items[item.id].map { Self.newer($0, item) } ?? item
        }
    }

    /// An item with its steps, kept while it is read on a page of its own.
    public mutating func pin(_ item: Item, inner: [Item]) {
        pinned.insert(item.id)
        if items[item.id] == nil {
            items[item.id] = item
            loose.insert(item.id)
        }
        take(inner: inner, of: item.id)
    }

    public mutating func unpin(_ id: String) {
        guard pinned.remove(id) != nil, loose.remove(id) != nil else { return }
        release([id])
    }

    /// Whether the steps inside an item are held, or it has none.
    public func holdsInner(of id: String) -> Bool { opened.contains(id) || items[id]?.inner != true }

    /// Lets sections go; the last stays.
    public mutating func drop(_ starts: Set<Int>) {
        let going = starts.intersection(held).subtracting(outline.last.map { [$0.start] } ?? [])
        guard !going.isEmpty else { return }
        // The outline tells them older than they are: so are the copies of them this device kept.
        if outline.contains(where: { going.contains($0.start) && (changedAt[$0.start] ?? 0) > $0.seq }) { isStale = true }
        held.subtract(going)
        let gone = going.flatMap { members.removeValue(forKey: $0) ?? [] }
        for id in gone { place[id] = nil }
        release(gone)
        settle()
    }

    // MARK: Where things are

    /// The index of the section a position is in.
    public func index(at position: Int) -> Int? {
        guard !outline.isEmpty else { return nil }
        var low = 0, high = outline.count - 1
        while low < high {
            let middle = (low + high + 1) / 2
            if outline[middle].start <= position { low = middle } else { high = middle - 1 }
        }
        return low
    }

    public func end(of index: Int) -> Int { index + 1 < outline.count ? outline[index + 1].start : .max }

    /// The section each row is of; none for a blank, or with no sections. A row of a whole turn is in
    /// the part that shows it.
    public func sections(of rows: [TranscriptRow]) -> [Int?] {
        guard isSectioned else { return Array(repeating: nil, count: rows.count) }
        var last: Int?
        return rows.map { row in
            if case .space = row.content { last = nil; return nil }
            let words = row.id.split(separator: "#", maxSplits: 1)[0]
            let parts = words.split(separator: ":", maxSplits: 1)
            if let start = place[String(words)] ?? (parts.count == 2 ? place[String(parts[1])] : nil) {
                last = start
            } else if let turn = row.turnId ?? (parts.count == 2 ? String(parts[1]) : nil), let range = sections(of: turn) {
                let begins = ["header", "exchanges", "reverted"].contains(parts[0])
                last = outline[begins ? range.lowerBound : range.upperBound].start
            }
            return last
        }
    }

    /// The last sections, at least two, and as many as hold so many items.
    public func lastSections(holding count: Int) -> [Int] {
        var items = 0, first = outline.count
        while first > 0, items < count || outline.count - first < 2 {
            first -= 1
            items += outline[first].items
        }
        return outline[first...].map(\.start)
    }

    /// Of the sections in an outline not taken yet, those held here, at least in part, that changed
    /// after `since`: their records are out of date.
    public func outdated(by patch: SectionOutline, since: Int) -> [Int] {
        let next = (patch.epoch == epoch ? Array(outline.prefix(patch.keep)) : []) + patch.sections
        let stretches = outline.indices.filter { held.contains(outline[$0].start) }.map { outline[$0].start..<end(of: $0) }
        return next.indices.filter { index in
            let end = index + 1 < next.count ? next[index + 1].start : Int.max
            return next[index].seq > since && stretches.contains { $0.overlaps(next[index].start..<end) }
        }.map { next[$0].start }
    }

    /// The sections a turn held, or held in part, is in.
    public func sections(of turn: String) -> ClosedRange<Int>? { spans[turn] ?? turnHome[turn].flatMap { index(at: $0) }.map { $0...$0 } }

    /// A section held, as the Host gave it and changed since: for this device's copy.
    public func content(of start: Int, without left: (String) -> Bool = { _ in false }) -> SectionContent? {
        guard held.contains(start), let index = index(at: start), outline[index].start == start else { return nil }
        let own = (members[start] ?? []).filter { !left($0) }.compactMap { items[$0] }.sorted { $0.position < $1.position }
        let inside = Set(own.compactMap(\.turnId))
        return SectionContent(start: start, seq: outline[index].seq, items: own, turns: inside.compactMap { turns[$0] },
                              around: inside.flatMap { spans[$0] == nil ? [] : essentials(of: $0) }.filter { place[$0.id] != start })
    }

    /// The index of the section an item belongs to: where it stands, or its turn's last when the
    /// conversation had gone on to another turn by then.
    private func home(_ item: Item) -> Int? {
        guard let at = index(at: item.position), let turn = item.turnId else { return index(at: item.position) }
        if let span = spans[turn] { return min(max(at, span.lowerBound), span.upperBound) }
        return turnHome[turn].flatMap { index(at: $0) } ?? at
    }

    private func holds(_ turn: String) -> Bool {
        if let span = spans[turn] { return span.contains { held.contains(outline[$0].start) } }
        return turnHome[turn].map(held.contains) ?? false
    }

    /// What every part of a long turn needs of the others, as the Host gives it (`SectionContent.around`).
    private static func isEssential(_ kind: String) -> Bool {
        ["user", "error", "request", "plan", "subagent", "notice", "compaction"].contains(kind) || kind.hasPrefix("x.")
    }

    private func essentials(of turn: String) -> [Item] {
        let found = items.values.filter { ($0.turnId ?? $0.of) == turn && $0.parentId == nil && Self.isEssential($0.kind) }
        let called = Set(found.compactMap { $0.kind == "request" ? $0.data["toolItemId"]?.string : nil })
        return (found + called.compactMap { items[$0] }.filter { !Self.isEssential($0.kind) }).sorted { $0.position < $1.position }
    }

    /// The sections to hold along with these, held, for the lines that stand for a run of turns
    /// (rewound ones, a coordinator's exchanges): from a run that reaches one's edge, on to where it
    /// ends, as far as that is known. Through a turn in many parts only its ends are needed.
    public func reach(from near: Set<Int>, foldsExchanges: Bool) -> Set<Int> {
        enum Run { case rewound, exchange }
        func run(_ turn: String) -> Run? {
            guard let turn = turns[turn] else { return nil }
            return turn.isReverted ? .rewound : turn.foundNothingNew || (foldsExchanges && turn.isExchange) ? .exchange : nil
        }
        var wanted = near
        for start in near where held.contains(start) {
            for forward in [false, true] {
                guard var at = index(at: start) else { continue }
                var kind: Run?
                while true {
                    wanted.insert(outline[at].start)
                    // Not here yet: it tells once it is.
                    guard held.contains(outline[at].start) else { break }
                    let inside = turnsInOrder(in: at)
                    let along = forward ? inside.last : inside.first
                    guard let edge = along, let of = run(edge), kind == nil || kind == of,
                          kind == nil || inside.allSatisfy({ run($0) == of }) else { break }
                    kind = of
                    let ends = sections(of: edge) ?? at...at
                    let next = forward ? (ends.upperBound > at ? ends.upperBound : at + 1) : (ends.lowerBound < at ? ends.lowerBound : at - 1)
                    guard outline.indices.contains(next) else { break }
                    at = next
                }
            }
        }
        return wanted
    }

    /// The turns in a section held, in order, without those only noted of late.
    private func turnsInOrder(in index: Int) -> [String] {
        var seen: Set<String> = []
        let end = end(of: index)
        return (members[outline[index].start] ?? []).compactMap { items[$0] }.filter { $0.position < end }.sorted { $0.position < $1.position }
            .compactMap(\.turnId).filter { seen.insert($0).inserted }
    }

    // MARK: Keeping it

    private mutating func put(_ turn: Turn) {
        guard (turns[turn.id]?.seq ?? .min) <= turn.seq else { return }
        turns[turn.id] = turn
        lastTurn = max(lastTurn, turn.position)
    }

    private mutating func put(_ id: String, in start: Int) {
        if let before = place[id], before != start { members[before]?.remove(id) }
        place[id] = start
        members[start, default: []].insert(id)
        loose.remove(id)
    }

    private mutating func put(_ item: Item) {
        if let current = items[item.id] {
            if current.seq > item.seq {
                if place[item.id] != nil { missedItems[item.id] = nil }
                return
            }
            let updated = Self.newer(current, item)
            items[item.id] = updated
            // Answered elsewhere: nothing more to ask.
            if loose.contains(item.id), !pinned.contains(item.id), updated.status != "pending" || updated.deleted { remove(item.id) }
            guard isSectioned else { return }
            var top = updated
            while let above = top.parentId.flatMap({ items[$0] }) { top = above }
            // Of a section not held, though the item is.
            guard let start = place[top.id] else {
                isStale = true
                if updated.parentId == nil { noteMissed(updated) }
                return
            }
            missedItems[updated.id] = nil
            changedAt[start] = max(changedAt[start] ?? 0, updated.seq)
            if let turn = top.turnId ?? top.of, Self.isEssential(top.kind) { changed(turn: turn, at: updated.seq) }
            return
        }
        guard isSectioned else { items[item.id] = item; return }
        if let parent = item.parentId {
            if opened.contains(parent) {
                items[item.id] = item
                opened.insert(item.id)
            } else if !item.deleted {
                items[parent]?.inner = true
            }
            return
        }
        // Of a turn held, or one that has only begun, or none.
        if item.turnId.map({ turns[$0] != nil }) ?? true, let index = home(item), held.contains(outline[index].start) {
            items[item.id] = item
            put(item.id, in: outline[index].start)
            missedItems[item.id] = nil
            changedAt[outline[index].start] = max(changedAt[outline[index].start] ?? 0, item.seq)
            if let turn = item.turnId, Self.isEssential(item.kind) { changed(turn: turn, at: item.seq) }
            if let turn = item.turnId, spans[turn] == nil { turnHome[turn] = outline[index].start }
            return
        }
        if let previous = missedItems[item.id], previous.seq > item.seq { return }
        isStale = true
        noteMissed(item)
        guard !item.deleted else { return }
        if let turn = item.turnId, holds(turn), Self.isEssential(item.kind) {
            items[item.id] = item
            around[turn, default: []].insert(item.id)
        } else if item.kind == "request", item.status == "pending" {
            items[item.id] = item
            loose.insert(item.id)
        }
    }

    private mutating func noteMissed(_ item: Item) {
        if let current = missedItems[item.id] {
            guard current.seq <= item.seq else { return }
            missedItems[item.id] = Self.newer(current, item)
        } else {
            missedItems[item.id] = item
        }
    }

    private mutating func noteMissed(_ turn: Turn) {
        guard (missedTurns[turn.id]?.seq ?? .min) <= turn.seq else { return }
        missedTurns[turn.id] = turn
    }

    /// The newer of two records of an item. A streamed answer can be ahead of the stored record: the
    /// longer text stays until that catches up.
    private static func newer(_ current: Item, _ next: Item) -> Item {
        guard current.seq <= next.seq else { return current }
        var next = next
        next.inner = next.inner ?? current.inner
        next.of = next.of ?? current.of
        guard next.status == "running", current.text.utf16.count > next.text.utf16.count, current.text.hasPrefix(next.text),
              case .object(var data) = next.data else { return next }
        data["text"] = .string(current.text)
        next.data = .object(data)
        return next
    }

    /// Every part of a turn that is held shows this change of it.
    private mutating func changed(turn: String, at seq: Int) {
        guard let range = sections(of: turn) else { return }
        for index in range where held.contains(outline[index].start) { changedAt[outline[index].start] = max(changedAt[outline[index].start] ?? 0, seq) }
    }

    /// Only while something asked for may still cross them.
    private mutating func trimMissed() {
        if missedItems.count > 400 {
            let newest = missedItems.values.sorted { $0.seq > $1.seq }.prefix(200)
            forgotten = max(forgotten, missedItems.values.filter { item in !newest.contains { $0.id == item.id } }.map(\.seq).max() ?? 0)
            missedItems = Dictionary(uniqueKeysWithValues: newest.map { ($0.id, $0) })
        }
        if missedTurns.count > 400 {
            let newest = missedTurns.values.sorted { $0.seq > $1.seq }.prefix(200)
            forgotten = max(forgotten, missedTurns.values.filter { turn in !newest.contains { $0.id == turn.id } }.map(\.seq).max() ?? 0)
            missedTurns = Dictionary(uniqueKeysWithValues: newest.map { ($0.id, $0) })
        }
    }

    /// Changes that came while a section was on its way, read before them.
    private mutating func replayMissed() {
        let stale = isStale
        for turn in missedTurns.values where holds(turn.id) {
            put(turn)
            missedTurns[turn.id] = nil
        }
        for item in missedItems.values.sorted(by: { $0.position < $1.position }) { put(item) }
        isStale = stale
    }

    private mutating func take(_ content: SectionContent) {
        guard let index = index(at: content.start), outline[index].start == content.start else { return }
        held.insert(content.start)
        for turn in content.turns {
            put(turn)
            if let missed = missedTurns[turn.id], missed.seq <= turn.seq { missedTurns[turn.id] = nil }
            if spans[turn.id] == nil { turnHome[turn.id] = content.start }
        }
        for item in content.items {
            items[item.id] = items[item.id].map { Self.newer($0, item) } ?? item
            put(item.id, in: content.start)
            if let missed = missedItems[item.id], missed.seq <= item.seq { missedItems[item.id] = nil }
            if let turn = item.turnId ?? items[item.id]?.of { around[turn]?.remove(item.id) }
            items[item.id]?.of = nil
        }
        for item in content.around {
            items[item.id] = items[item.id].map { Self.newer($0, item) } ?? item
            loose.remove(item.id)
            if place[item.id] == nil, let turn = item.turnId ?? item.of { around[turn, default: []].insert(item.id) }
        }
    }

    /// The outline brought up to date, and what is held put where it now belongs: a section is held
    /// when all of its stretch was and, for records not followed since `since`, it has not changed.
    private mutating func arrange(_ patch: SectionOutline, since: Int) {
        let before = outline, was = held, wasWhole = !items.isEmpty && begins(patch)
        outline = (patch.epoch == epoch ? Array(before.prefix(patch.keep)) : []) + patch.sections
        epoch = patch.epoch
        outlineSeq = max(outlineSeq, patch.seq)
        isStale = false
        guard !outline.isEmpty else { return }
        var stretches: [Range<Int>] = []
        if before.isEmpty, wasWhole { stretches = [outline[0].start..<Int.max] }
        for (index, section) in before.enumerated() where was.contains(section.start) {
            let end = index + 1 < before.count ? before[index + 1].start : Int.max
            if let last = stretches.last, last.upperBound == section.start {
                stretches[stretches.count - 1] = last.lowerBound..<end
            } else {
                stretches.append(section.start..<end)
            }
        }
        held = []
        var stretch = 0
        for (index, section) in outline.enumerated() {
            while stretch < stretches.count, stretches[stretch].upperBound < end(of: index) { stretch += 1 }
            guard stretch < stretches.count else { break }
            if stretches[stretch].lowerBound <= section.start, section.seq <= since { held.insert(section.start) }
        }
        changedAt = changedAt.filter { held.contains($0.key) }
        spans = [:]
        for (index, section) in outline.enumerated() {
            for part in section.parts ?? [] { spans[part.turnId] = (spans[part.turnId]?.lowerBound ?? index)...index }
        }
        let kept = items.values.filter { $0.parentId == nil && !loose.contains($0.id) }.sorted { $0.position < $1.position }
        // A turn's section is the one its first item is in, or the one it was known to be in when
        // only a late item of it is here.
        turnHome = [:]
        place = [:]
        members = [:]
        around = [:]
        var gone: [String] = []
        for item in kept {
            guard let index = home(item) else { continue }
            let start = outline[index].start
            if let turn = item.turnId, spans[turn] == nil, turnHome[turn] == nil { turnHome[turn] = start }
            if held.contains(start) { put(item.id, in: start) } else { gone.append(item.id) }
        }
        release(gone)
    }

    /// Items whose section went. What a turn's other parts need of them stays for those, a request
    /// still waiting stays for the composer, and the rest goes with what is inside it.
    private mutating func release(_ ids: [String]) {
        var needed: Set<String> = []
        // What stands in no turn goes with the one before it, each section beginning with one.
        var turn: String?
        for item in ids.compactMap({ items[$0] }).sorted(by: { $0.position < $1.position }) where item.parentId == nil {
            if let own = item.turnId { if home(item) == index(at: item.position) { turn = own } } else if item.of == nil { items[item.id]?.of = turn }
        }
        for turn in Set(ids.compactMap { items[$0]?.turnId ?? items[$0]?.of }) where spans[turn] != nil && holds(turn) {
            let essential = essentials(of: turn).map(\.id)
            needed.formUnion(essential)
            around[turn] = Set(essential.filter { place[$0] == nil })
        }
        var removed: Set<String> = []
        func drop(_ id: String) {
            if pinned.contains(id) || items[id].map({ $0.kind == "request" && $0.status == "pending" }) ?? false { loose.insert(id) } else { items[id] = nil; removed.insert(id) }
        }
        for id in ids where !needed.contains(id) { drop(id) }
        for (turn, ids) in around where !holds(turn) {
            around[turn] = nil
            for id in ids where place[id] == nil { drop(id) }
        }
        while !opened.isDisjoint(with: removed) {
            let gone = opened.intersection(removed)
            opened.subtract(gone)
            removed = Set(items.values.filter { $0.parentId.map(gone.contains) ?? false }.map(\.id))
            for id in removed { items[id] = nil }
        }
        turnHome = turnHome.filter { held.contains($0.value) }
        turns = turns.filter { holds($0.key) || $0.value.isRunning || $0.value.isQueued }
    }

    /// What is not held, worked out again.
    private mutating func settle() {
        layout = HeldLayout()
        guard held.count < outline.count else { return }
        var index = 0
        while index < outline.count {
            guard !held.contains(outline[index].start) else { index += 1; continue }
            let first = index
            while index < outline.count, !held.contains(outline[index].start) { index += 1 }
            var space = SectionSpace(sections: [], end: index < outline.count ? outline[index].start : .max, runner: .init(), own: .init())
            for at in first..<index {
                let section = outline[at], parts = section.parts ?? []
                // A part with neither end of its turn is all its section has.
                let within = parts.first.flatMap { part in spans[part.turnId].flatMap { $0.lowerBound < at && at < $0.upperBound ? part.turnId : nil } }
                space.sections.append(.init(start: section.start, within: within, turns: parts.map(\.turnId)))
                space.runner = .init(agent: section.agent ?? space.runner.agent, model: section.model ?? space.runner.model)
                let own = section.own ?? .init(agent: section.agent, model: section.model)
                space.own = .init(agent: own.agent ?? space.own.agent, model: own.model ?? space.own.model)
                for part in parts where holds(part.turnId) {
                    let span = spans[part.turnId]!
                    layout.omitted[part.turnId, default: []].append(
                        OmittedPart(start: section.start, end: end(of: at), part: part, first: at == span.lowerBound, last: at == span.upperBound))
                }
            }
            if let turn = space.sections[0].within, first > 0, index < outline.count, space.sections.allSatisfy({ $0.within == turn }) { space.inside = turn }
            layout.spaces.append(space)
        }
        for (turn, span) in spans where holds(turn) && span.upperBound + 1 < outline.count { layout.ends[turn] = end(of: span.upperBound) }
        for (turn, start) in turnHome {
            if let index = self.index(at: start), index + 1 < outline.count { layout.ends[turn] = end(of: index) }
        }
    }
}
