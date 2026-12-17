import Foundation
import OrZenKit

/// A conversation's place in a sorted list: in a project, its coordinator first (2026-11-17 user's
/// request); then pinned, then the newest first. The id breaks ties, so every entry has one place
/// and is found by binary search.
struct SidebarEntry: Identifiable, Sendable {
    var id: String
    var pinned: Bool
    var activityAt: String
    var lead = false

    func precedes(_ other: SidebarEntry) -> Bool {
        if lead != other.lead { return lead }
        if pinned != other.pinned { return pinned }
        if activityAt != other.activityAt { return activityAt > other.activityAt }
        return id < other.id
    }
}

extension SidebarEntry {
    init(listing conversation: Conversation) {
        self.init(id: conversation.id, pinned: conversation.pinnedAt != nil, activityAt: conversation.activityAt, lead: conversation.isCoordinator)
    }
}

struct SearchEntry: Identifiable, Sendable {
    var id: String
    var activityAt: String
    var title: String
    var place: String

    func precedes(_ other: SearchEntry) -> Bool {
        activityAt != other.activityAt ? activityAt > other.activityAt : id < other.id
    }
}

struct SidebarGroup: Sendable {
    let key: String
    var entries: [SidebarEntry] = []
    var tally = DotTally()
    var active = 0
    var waiting: Int { tally.needs }

    mutating func add(_ conversation: Conversation, sorted: Bool) {
        let entry = SidebarEntry(listing: conversation)
        if sorted { entries.insert(entry, at: entries.slot { $0.precedes(entry) }) } else { entries.append(entry) }
        count(conversation, by: 1)
    }

    mutating func remove(_ conversation: Conversation) {
        let entry = SidebarEntry(listing: conversation)
        entries.removeSorted(id: entry.id, at: entries.slot { $0.precedes(entry) })
        count(conversation, by: -1)
    }

    private mutating func count(_ conversation: Conversation, by step: Int) {
        tally.add(conversation, by: step)
        if conversation.status != .idle || conversation.goesOn { active += step }
    }

    var latest: String {
        var latest = ""
        for entry in entries {
            latest = max(latest, entry.activityAt)
            if !entry.pinned && !entry.lead { break }
        }
        return latest
    }
}

struct DotTally: Equatable, Sendable {
    var count = 0
    var needs = 0, failedUnread = 0, running = 0, awaiting = 0, unread = 0, failed = 0

    init(count: Int = 0) { self.count = count }

    static func + (a: DotTally, b: DotTally) -> DotTally {
        var sum = a
        sum.count += b.count
        sum.needs += b.needs
        sum.failedUnread += b.failedUnread
        sum.running += b.running
        sum.awaiting += b.awaiting
        sum.unread += b.unread
        sum.failed += b.failed
        return sum
    }

    mutating func add(_ conversation: Conversation?, by step: Int = 1) {
        count += step
        guard let conversation else { return }
        switch StateDot(SidebarModel.glyph(conversation)) {
        case .needs: needs += step
        case .failedUnread: failedUnread += step
        case .running: running += step
        case .awaiting: awaiting += step
        case .unread: unread += step
        case .failed: failed += step
        default: break
        }
    }
}

struct ActivityCounts: Equatable, Sendable {
    var waiting = 0
    var running = 0
    var unread = 0
    var failedUnread = 0

    var badge: Int { waiting + unread + failedUnread }
}

struct SidebarIndex: Sendable {
    private(set) var groups: [String: SidebarGroup] = [:]
    private(set) var order: [String] = []
    private(set) var recent: [SearchEntry] = []
    private(set) var places: [String: Int] = [:]
    private(set) var archived: [SidebarEntry] = []
    private(set) var listed: [SidebarEntry] = []
    private(set) var counts = ActivityCounts()

    init() {}

    init(_ conversations: some Sequence<Conversation>) {
        for conversation in conversations { add(conversation, sorted: false) }
        for key in groups.keys { groups[key]?.entries.sort { $0.precedes($1) } }
        recent.sort { $0.precedes($1) }
        archived.sort { $0.precedes($1) }
        listed.sort { $0.precedes($1) }
        order = groups.keys.sorted { Self.groupPrecedes(groups[$0]!, groups[$1]!) }
    }

    mutating func update(from old: Conversation?, to new: Conversation?) {
        var touched: [String] = []
        if let old {
            remove(old)
            if Self.isListed(old) { touched.append(SidebarModel.groupKey(old)) }
        }
        if let new {
            add(new, sorted: true)
            if Self.isListed(new) { touched.append(SidebarModel.groupKey(new)) }
        }
        for key in Set(touched) { reorder(key) }
    }

    /// The newest conversations whose titles contain `words` (folded), or that are in one of
    /// `places`, at most `limit`.
    func search(_ words: String, places matched: Set<String> = [], limit: Int) -> [SearchEntry] {
        var found: [SearchEntry] = []
        for entry in recent where words.isEmpty || SearchText.contains(entry.title, words) || (!matched.isEmpty && matched.contains(entry.place)) {
            found.append(entry)
            if found.count == limit { break }
        }
        return found
    }

    static func merged(_ lists: [(host: String, entries: [SidebarEntry])]) -> [(host: String, entry: SidebarEntry)] {
        var merged: [(host: String, entry: SidebarEntry)] = []
        merged.reserveCapacity(lists.reduce(0) { $0 + $1.entries.count })
        var next = [Int](repeating: 0, count: lists.count)
        while true {
            var first: Int?
            for index in lists.indices where next[index] < lists[index].entries.count {
                if let best = first, !lists[index].entries[next[index]].precedes(lists[best].entries[next[best]]) { continue }
                first = index
            }
            guard let first else { return merged }
            merged.append((lists[first].host, lists[first].entries[next[first]]))
            next[first] += 1
        }
    }

    static func isListed(_ conversation: Conversation) -> Bool {
        conversation.parentId == nil && conversation.archivedAt == nil && conversation.deletedAt == nil
    }

    private static func groupPrecedes(_ a: SidebarGroup, _ b: SidebarGroup) -> Bool {
        let (left, right) = (a.latest, b.latest)
        return left != right ? left > right : a.key < b.key
    }

    private static func archivedEntry(_ conversation: Conversation) -> SidebarEntry {
        SidebarEntry(id: conversation.id, pinned: false, activityAt: conversation.activityAt)
    }

    private static func searchEntry(_ conversation: Conversation) -> SearchEntry {
        SearchEntry(id: conversation.id, activityAt: conversation.activityAt, title: SearchText.fold(conversation.title),
                    place: SidebarModel.groupKey(conversation))
    }

    private mutating func add(_ conversation: Conversation, sorted: Bool) {
        guard conversation.parentId == nil, conversation.deletedAt == nil else { return }
        let search = Self.searchEntry(conversation)
        if sorted { recent.insert(search, at: recent.slot { $0.precedes(search) }) } else { recent.append(search) }
        if !search.place.isEmpty { places[search.place, default: 0] += 1 }
        guard conversation.archivedAt == nil else {
            let entry = Self.archivedEntry(conversation)
            if sorted { archived.insert(entry, at: archived.slot { $0.precedes(entry) }) } else { archived.append(entry) }
            return
        }
        count(conversation, by: 1)
        let key = SidebarModel.groupKey(conversation)
        groups[key, default: SidebarGroup(key: key)].add(conversation, sorted: sorted)
        let entry = SidebarEntry(listing: conversation)
        if sorted { listed.insert(entry, at: listed.slot { $0.precedes(entry) }) } else { listed.append(entry) }
    }

    private mutating func remove(_ conversation: Conversation) {
        guard conversation.parentId == nil, conversation.deletedAt == nil else { return }
        let search = Self.searchEntry(conversation)
        recent.removeSorted(id: search.id, at: recent.slot { $0.precedes(search) })
        if !search.place.isEmpty {
            let left = (places[search.place] ?? 1) - 1
            places[search.place] = left > 0 ? left : nil
        }
        guard conversation.archivedAt == nil else {
            let entry = Self.archivedEntry(conversation)
            archived.removeSorted(id: entry.id, at: archived.slot { $0.precedes(entry) })
            return
        }
        count(conversation, by: -1)
        groups[SidebarModel.groupKey(conversation)]?.remove(conversation)
        let entry = SidebarEntry(listing: conversation)
        listed.removeSorted(id: entry.id, at: listed.slot { $0.precedes(entry) })
    }

    private mutating func count(_ conversation: Conversation, by step: Int) {
        switch SidebarModel.glyph(conversation) {
        case .needs: counts.waiting += step
        case .running, .awaiting: counts.running += step
        case .unread: counts.unread += step
        case .failedUnread: counts.failedUnread += step
        default: break
        }
    }

    private mutating func reorder(_ key: String) {
        order.removeAll { $0 == key }
        guard let group = groups[key] else { return }
        if group.entries.isEmpty {
            groups[key] = nil
            return
        }
        order.insert(key, at: order.slot { Self.groupPrecedes(groups[$0]!, group) })
    }
}

enum SearchText {
    static func fold(_ text: String) -> String {
        var capitals = false
        for scalar in text.unicodeScalars {
            switch scalar.value {
            case 65...90: capitals = true
            case 0xC0...0x24F, 0x370...0x58F, 0x1E00...0x1FFF, 0x2160...0x216F, 0x24B6...0x24CF, 0xFF21...0xFF3A: return text.lowercased()
            default: break
            }
        }
        return capitals ? String(decoding: text.utf8.map { (65...90).contains($0) ? $0 + 32 : $0 }, as: UTF8.self) : text
    }

    static func contains(_ text: String, _ words: String) -> Bool {
        var text = text, words = words
        return text.withUTF8 { haystack in
            words.withUTF8 { needle in memmem(haystack.baseAddress, haystack.count, needle.baseAddress, needle.count) != nil }
        }
    }
}

extension Array {
    func slot(_ precedes: (Element) -> Bool) -> Int {
        var low = 0, high = count
        while low < high {
            let middle = (low + high) / 2
            if precedes(self[middle]) { low = middle + 1 } else { high = middle }
        }
        return low
    }
}

extension Array where Element: Identifiable, Element.ID == String {
    mutating func removeSorted(id: String, at slot: Int) {
        if slot < count, self[slot].id == id { remove(at: slot) } else if let index = firstIndex(where: { $0.id == id }) { remove(at: index) }
    }
}

enum SidebarModel {
    /// A group's conversations as the dots after its name, plain ones (`StateDotLayer.plain`): the
    /// ones to notice first at the start (waiting for you or a held queue, failed and not seen,
    /// running or going on, not seen yet, failed and seen), then the rest, one each up to five;
    /// past five a sixth fades out at the end (`more`). The Mac and the phone draw them. Simple on
    /// purpose, as the user asked: the group opened tells the rest.
    static func dots(_ tally: DotTally) -> (marks: [StateDot], more: Bool) {
        let kinds: [(StateDot, Int)] = [(.needs, tally.needs), (.failedUnread, tally.failedUnread), (.running, tally.running + tally.awaiting),
                                        (.unread, tally.unread), (.failed, tally.failed)]
        let rest = tally.count - kinds.reduce(0) { $0 + $1.1 }
        var marks: [StateDot] = []
        for (mark, number) in kinds + [(.done, rest)] {
            marks += Array(repeating: mark, count: max(0, min(number, 5 - marks.count)))
        }
        return (marks, tally.count > 5)
    }

    static func groupKey(_ conversation: Conversation) -> String { conversation.isProject ? conversation.projectPath : "" }
    static func groupId(host: String, _ conversation: Conversation) -> String { groupId(host: host, key: groupKey(conversation)) }
    static func groupId(host: String, key: String) -> String { key.isEmpty ? "|" : "\(host)|\(key)" }

    static let inactiveAfter: TimeInterval = 48 * 3600

    static func glyph(_ conversation: Conversation, now: Date = Date()) -> Glyph {
        switch conversation.status {
        case .waiting: return .needs
        case .running: return .running
        case .idle:
            if conversation.goesOn { return .awaiting }
            if conversation.queueHeld { return .paused }
            let unread = conversation.isUnread && conversation.archivedAt == nil
            // A last turn that failed stays marked until another one runs.
            if conversation.lastTurnStatus == "failed" { return unread ? .failedUnread : .failed }
            if unread { return .unread }
            return isQuiet(conversation, now: now) ? .inactive : .done
        }
    }

    static func isQuiet(_ conversation: Conversation, now: Date = Date()) -> Bool {
        TimeText.date(conversation.activityAt).map { now.timeIntervalSince($0) > inactiveAfter } ?? false
    }
}

extension Conversation {
    var goesOn: Bool {
        continues != nil && !(continues == "follow_up" && isUnread && archivedAt == nil)
    }
}

struct ProjectRef: Hashable, Sendable {
    var host: String
    var cwd: String
}

extension AppModel {
    func projects(matching words: String, limit: Int) -> [ProjectRef] {
        guard !words.isEmpty else { return [] }
        var found: [(project: ProjectRef, latest: String)] = []
        for host in hosts {
            for (key, group) in host.sidebar.groups where !key.isEmpty && SearchText.contains(SearchText.fold(host.placeName(key)), words) {
                found.append((ProjectRef(host: host.id, cwd: key), group.latest))
            }
        }
        found.sort { $0.latest != $1.latest ? $0.latest > $1.latest : ($0.project.cwd, $0.project.host) < ($1.project.cwd, $1.project.host) }
        return found.prefix(limit).map(\.project)
    }

    func locate(_ project: ProjectRef) {
        if listOrder != .projects { listOrder = .projects }
        if let scope = listScope, scope != project.host { listScope = nil }
        groupChoices[SidebarModel.groupId(host: project.host, key: project.cwd)] = true
        locating = project
    }
}

extension HostModel {
    /// ⌘K's and the phone's search: the newest conversations whose titles or projects' names
    /// contain `words` (folded), at most `limit`. A project's name is the one shown for it.
    func search(_ words: String, limit: Int) -> [SearchEntry] {
        let places = words.isEmpty ? [] : Set(sidebar.places.keys.filter { SearchText.contains(SearchText.fold(placeName($0)), words) })
        return sidebar.search(words, places: places, limit: limit)
    }

    var recentProjects: [String] {
        let projects = conversations.values.filter { $0.isProject && $0.parentId == nil }.sorted { $0.activityAt > $1.activityAt }
        var seen = Set<String>()
        return projects.compactMap { seen.insert($0.projectPath).inserted ? $0.projectPath : nil }.prefix(8).map { $0 }
    }
}
