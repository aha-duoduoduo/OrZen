import Foundation
import OrZenKit

@MainActor
enum NewPagePicks {
    struct Active: Identifiable {
        var host: String
        var id: String
        var title: String
        var place: String
        var machine: String?
        var cwd: String?
        var glyph: Glyph
        var activityAt: String
    }

    static let lookBack = 200

    /// Waiting for you first, then failed and not yet seen, running, finished and unread; the
    /// newest first in each. `shared`: where all of them are, said once on the list's header line,
    /// unless it is the place chosen below.
    static func active(_ app: AppModel) -> (entries: [Active], shared: String) {
        var found: [Active] = []
        for host in app.hosts {
            for entry in host.sidebar.recent.prefix(lookBack) {
                guard let conversation = host.conversations[entry.id], SidebarIndex.isListed(conversation) else { continue }
                let glyph = SidebarModel.glyph(conversation)
                guard glyph == .needs || glyph == .running || glyph == .awaiting || glyph == .unread || glyph == .failedUnread else { continue }
                let place = host.placeName(conversation.isProject ? conversation.projectPath : nil)
                found.append(Active(host: host.id, id: conversation.id, title: conversation.title.isEmpty ? String(localized: "新对话") : conversation.title,
                                    place: place, cwd: conversation.isProject ? conversation.projectPath : nil, glyph: glyph, activityAt: conversation.activityAt))
            }
        }
        let rank: [Glyph: Int] = [.needs: 0, .failedUnread: 1, .running: 2, .awaiting: 2, .unread: 3]
        var shown = Array(found.sorted { (rank[$0.glyph] ?? 3, $1.activityAt) < (rank[$1.glyph] ?? 3, $0.activityAt) }.prefix(4))
        let machines = Set(shown.map(\.host))
        let onePlace = Set(shown.map { "\($0.host)|\($0.place)" }).count == 1
        func machine(_ host: String) -> String? {
            app.hosts.count > 1 && host != app.draft.host ? app.host(host)?.name : nil
        }
        var shared = ""
        if let first = shown.first, machines.count == 1 {
            let chosen = onePlace && first.host == app.draft.host && first.cwd == app.draft.cwd
            shared = chosen ? "" : onePlace ? [machine(first.host), first.place].compactMap { $0 }.joined(separator: " · ") : machine(first.host) ?? ""
        }
        for index in shown.indices {
            shown[index].machine = onePlace || machines.count == 1 ? nil : machine(shown[index].host)
            if onePlace { shown[index].place = "" }
        }
        return (shown, shared)
    }

    static func places(_ app: AppModel) -> [String?] {
        guard let host = app.host(app.draft.host) else { return [nil] }
        var seen = Set<String>()
        var folders: [String] = []
        for entry in host.sidebar.recent.prefix(lookBack) where folders.count < 4 {
            guard let conversation = host.conversations[entry.id], conversation.isProject, seen.insert(conversation.projectPath).inserted else { continue }
            folders.append(conversation.projectPath)
        }
        if let chosen = app.draft.cwd, !folders.contains(chosen) { folders.insert(chosen, at: 0) }
        return folders.map { Optional($0) } + [nil]
    }
}
