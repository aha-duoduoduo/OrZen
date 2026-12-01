import CoreGraphics
import Foundation
import OrZenKit

/// How the list of conversations is laid out: under their projects, or all of them by time.
enum ListOrder: String, Codable, Sendable { case projects, time }

/// The rows of the list of conversations, as the Mac's sidebar and the phone's list show them, the
/// machines shown (`AppModel.listedHosts`) mixed together: the chats first (empty too, while a
/// machine is reached), then the projects, or
/// by time all the conversations with their projects' marks; the archive last. 更早 and 归档 sit
/// at the list's foot, over the space a short list leaves (`spacer`). No machine is named:
/// one out of reach dims its rows. Which groups are open is the same rule on both: the newest, any
/// with something running or waiting, the open conversation's, and those the user opened or closed.
/// A group shows its first ten conversations (further down to the open one), the next half under
/// a chevron that unfolds the rest.
enum SidebarRow: Equatable {
    case empty(text: String)
    case group(host: String, key: String, open: Bool, dimmed: Bool, spaced: Bool)
    /// The chats of all the machines shown, in one group, always first.
    case chats(open: Bool, dimmed: Bool)
    /// 归档, after the projects: closed until it is opened.
    case archive(count: Int, open: Bool, spaced: Bool)
    /// `marked`: its project's mark before its title, as nothing else says where it is.
    case conversation(host: String, id: String, dimmed: Bool, marked: Bool)
    /// The conversation after a folded group's last shown, half of it fading over a chevron.
    case more(group: String, host: String, id: String, dimmed: Bool)
    /// After an unfolded group's last: a chevron that folds it again.
    case less(group: String)
    /// In the list by time, the projects' coordinators, the pinned conversations, or a day and its
    /// conversations: the list names no times, so the days say how old what follows is, each a
    /// group that folds as the archive under them does, with its mark, its name and what is in it.
    case day(Day, open: Bool, spaced: Bool, tally: DotTally)
    /// Before 更早 (by time) or 归档: the space a short list leaves under its other rows, so these
    /// two sit at its foot whether or not anything is open (the user asked, 2026-11-30: they followed
    /// the rows, the space under them empty). Each list makes it as tall as that space.
    case spacer

    enum Day: String, Sendable {
        case leads, pinned, today, yesterday, earlier

        var name: String {
            switch self {
            case .leads: String(localized: "协调")
            case .pinned: String(localized: "置顶")
            case .today: String(localized: "今天")
            case .yesterday: String(localized: "昨天")
            case .earlier: String(localized: "更早")
            }
        }

        /// The coordinator's mark for the coordinators, a pin for the pinned, the sun for today,
        /// the moon for the day gone, a clock turned back for the rest.
        var symbol: String {
            switch self {
            case .leads: "point.3.connected.trianglepath.dotted"
            case .pinned: "pin"
            case .today: "sun.max"
            case .yesterday: "moon"
            case .earlier: "clock.arrow.circlepath"
            }
        }
    }

    /// How many conversations a group shows until it is unfolded.
    static let folded = 10

    /// A day's id among the groups the user opened or closed; open until closed.
    static func dayId(_ day: Day) -> String { SidebarModel.groupId(host: "", key: "\u{0}day.\(day.rawValue)") }

    /// The archive's and the chats' ids among the groups the user opened or closed.
    static let archiveId = SidebarModel.groupId(host: "", key: "\u{0}archive")
    static let chatsId = SidebarModel.groupId(host: "", key: "")

    /// A conversation: a group that follows one is set apart (`height`).
    var isConversation: Bool {
        if case .conversation = self { true } else { false }
    }

    /// The same row, perhaps showing something else: it keeps its place and its view.
    func isSame(as other: SidebarRow) -> Bool {
        switch (self, other) {
        case (.empty, .empty), (.chats, .chats), (.archive, .archive), (.spacer, .spacer): true
        case (.more(let a, _, _, _), .more(let b, _, _, _)), (.less(let a), .less(let b)): a == b
        case (.day(let a, _, _, _), .day(let b, _, _, _)): a == b
        case (.group(let a, let x, _, _, _), .group(let b, let y, _, _, _)), (.conversation(let a, let x, _, _), .conversation(let b, let y, _, _)): x == y && a == b
        default: false
        }
    }

    /// Each row's height, with the space above it: 12 before a group that follows an open one's
    /// conversations. Groups stay close, a list of folders, an opened one among them too; the space
    /// after an open one's conversations ends them, so the next group never reads as one of them.
    /// A folded group's chevron ends it already: with the space after it too, the chevron sat far
    /// over the next group and close under the half-shown title (the user's, 2026-11-30).
    var height: CGFloat {
        switch self {
        case .empty: Theme.row
        case .group(_, _, _, _, let spaced), .archive(_, _, let spaced): Theme.label + (spaced ? 12 : 0)
        case .chats: Theme.label
        case .conversation: Theme.row
        case .more: Theme.row + Theme.fold / 2
        case .less: Theme.fold
        case .day(_, _, let spaced, _): Theme.label + (spaced ? 12 : 0)
        case .spacer: 0
        }
    }

    @MainActor
    static func rows(_ app: AppModel) -> [SidebarRow] {
        let hosts = app.listedHosts
        let offline = Set(hosts.filter(\.isOffline).map(\.id))
        var rows: [SidebarRow] = []
        // With nothing listed yet, a machine reached shows the chats, empty, in either order, to
        // start the first conversation from (the user asked, 2026-11-30: one line said there were none).
        // None reached says so; with no machine at all the phone's own page in the middle asks to
        // join one, alone.
        let nothing = hosts.allSatisfy(\.sidebar.order.isEmpty)
        if nothing, !hosts.isEmpty, !hosts.contains(where: \.isConnected) { rows.append(.empty(text: String(localized: "连接后显示对话"))) }
        let byTime = app.listOrder == .time && !nothing
        if byTime {
            // Every project's coordinator first, under 协调, above the pinned (the user asked,
            // 2026-11-17: they were among the day's others); the pinned ones next, under 置顶 (the
            // user asked to fold them away: they were under no name); then today's, yesterday's
            // and the earlier ones, each under its day. Each folds,
            // and shows its first ten as a project and the archive do (the user asked: they were
            // listed whole). 今天 is named at the list's top too, as the user chose (2026-11-17):
            // unnamed, its conversations, set in to where a project's titles start, left the column
            // of the day's mark empty.
            let starts = dayStarts()
            let byId = Dictionary(hosts.map { ($0.id, $0) }) { first, _ in first }
            // The conversations in runs of one day each, the coordinators and the pinned ones first.
            var runs: [(day: Day, list: [(host: String, entry: SidebarEntry)])] = []
            for (host, entry) in SidebarIndex.merged(hosts.map { ($0.id, $0.sidebar.listed) }) {
                let day: Day = entry.lead ? .leads : entry.pinned ? .pinned
                    : entry.activityAt >= starts.today ? .today : entry.activityAt >= starts.yesterday ? .yesterday : .earlier
                if let last = runs.indices.last, runs[last].day == day { runs[last].list.append((host, entry)) } else { runs.append((day, [(host, entry)])) }
            }
            for run in runs {
                let day = run.day
                // Set apart from the conversations of the one before it, as a group after an open one.
                let spaced = rows.last.map(\.isConversation) ?? false
                var tally = DotTally()
                for (host, entry) in run.list { tally.add(byId[host]?.conversations[entry.id]) }
                let open = app.groupChoices[dayId(day)] ?? true
                rows.append(.day(day, open: open, spaced: spaced, tally: tally))
                if open { appendConversations(run.list, group: dayId(day), to: &rows, app: app, offline: offline, marked: true) }
            }
        } else {
            appendGroups(to: &rows, app: app, hosts: hosts, offline: offline)
        }
        let afterOpen = rows.last.map(\.isConversation) ?? false
        let archived = hosts.reduce(0) { $0 + $1.sidebar.archived.count }
        // 更早, or the archive, and what follows, at the list's foot.
        let foot = rows.firstIndex { if case .day(.earlier, _, _, _) = $0 { true } else { false } } ?? (archived > 0 ? rows.count : nil)
        if let foot, foot > 0 { rows.insert(.spacer, at: foot) }
        if archived > 0 {
            let open = app.groupChoices[archiveId] ?? false
            rows.append(.archive(count: archived, open: open, spaced: afterOpen))
            if open {
                appendConversations(SidebarIndex.merged(hosts.map { ($0.id, $0.sidebar.archived) }), group: archiveId,
                                    to: &rows, app: app, offline: offline, marked: byTime)
            }
        }
        return rows
    }

    /// Where today and yesterday start here, as the records write their times (UTC, to the
    /// millisecond): times written alike compare as their text does, so no row's time is parsed.
    @MainActor
    private static func dayStarts(now: Date = Date()) -> (today: String, yesterday: String) {
        let today = Calendar.current.startOfDay(for: now)
        let yesterday = Calendar.current.date(byAdding: .day, value: -1, to: today) ?? today.addingTimeInterval(-86400)
        return (stamp.string(from: today), stamp.string(from: yesterday))
    }

    @MainActor private static let stamp: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    /// The chats, then the projects by their newest activity, with the open ones' conversations.
    @MainActor
    private static func appendGroups(to rows: inout [SidebarRow], app: AppModel, hosts: [HostModel], offline: Set<String>) {
        let chats = hosts.compactMap { host in host.sidebar.groups[""].map { (host: host, group: $0) } }
        var projects: [(host: HostModel, group: SidebarGroup, latest: String)] = []
        for host in hosts {
            for key in host.sidebar.order where !key.isEmpty {
                if let group = host.sidebar.groups[key] { projects.append((host, group, group.latest)) }
            }
        }
        projects.sort { a, b in
            a.latest != b.latest ? a.latest > b.latest : (a.group.key, a.host.id) < (b.group.key, b.host.id)
        }
        // The open conversation's group is shown open, and so at first is the newest one.
        var selected: String?
        if case .conversation(let key, let id) = app.selection, let host = app.host(key), let conversation = host.conversations[id], SidebarIndex.isListed(conversation) {
            selected = SidebarModel.groupId(host: key, conversation)
        }
        let chatsLatest = chats.map(\.group.latest).max() ?? ""
        // Shown without chats too while a machine is reached, to start one from.
        if !chats.isEmpty || hosts.contains(where: \.isConnected) {
            let active = chats.contains { $0.group.active > 0 }
            let open = !chats.isEmpty && (app.groupChoices[chatsId] ?? (chatsLatest >= (projects.first?.latest ?? "") || active || selected == chatsId))
            rows.append(.chats(open: open, dimmed: !chats.isEmpty && chats.allSatisfy { offline.contains($0.host.id) }))
            if open {
                appendConversations(SidebarIndex.merged(chats.map { ($0.host.id, $0.group.entries) }), group: chatsId,
                                    to: &rows, app: app, offline: offline, marked: false)
            }
        }
        for (position, project) in projects.enumerated() {
            let id = SidebarModel.groupId(host: project.host.id, key: project.group.key)
            let newest = position == 0 && project.latest > chatsLatest
            let open = app.groupChoices[id] ?? (newest || project.group.active > 0 || selected == id)
            let dimmed = offline.contains(project.host.id)
            rows.append(.group(host: project.host.id, key: project.group.key, open: open, dimmed: dimmed, spaced: rows.last.map(\.isConversation) ?? false))
            if open {
                appendConversations(project.group.entries.map { (project.host.id, $0) }, group: id, to: &rows, app: app, offline: offline, marked: false)
            }
        }
    }

    /// An open group's conversations: folded, the first ten, or down to the open one, then the
    /// next half; unfolded, all of them and the chevron that folds them.
    @MainActor
    private static func appendConversations(_ list: [(host: String, entry: SidebarEntry)], group: String, to rows: inout [SidebarRow],
                                            app: AppModel, offline: Set<String>, marked: Bool) {
        let unfolded = app.unfolded.contains(group)
        var shown = list.count
        if !unfolded, list.count > folded {
            shown = folded
            if case .conversation(let host, let id) = app.selection,
               let at = list[folded...].firstIndex(where: { $0.host == host && $0.entry.id == id }) {
                shown = at + 1
            }
        }
        for (host, entry) in list[..<shown] {
            rows.append(.conversation(host: host, id: entry.id, dimmed: offline.contains(host), marked: marked))
        }
        if shown < list.count {
            let (host, entry) = list[shown]
            rows.append(.more(group: group, host: host, id: entry.id, dimmed: offline.contains(host)))
        } else if unfolded, list.count > folded {
            rows.append(.less(group: group))
        }
    }
}
