import Foundation
import OrZenKit

extension HostModel {
    func placeName(_ cwd: String?) -> String { Self.placeName(cwd, names: projectNames) }

    func senders(to model: ConversationModel, others: [HostModel] = []) -> [String: String] {
        let own = conversations[model.id]
        var found: [String: String] = [:]
        let froms = model.items.values.filter { $0.kind == "user" }.map { $0.data["from"] } + model.turns.values.filter(\.isQueued).map(\.from)
            + model.turns.values.flatMap { $0.answeredTo?.array ?? [] }
        for from in froms {
            guard let id = from?["conversationId"]?.string, found[id] == nil else { continue }
            if let machine = from?["machine"]?.string {
                guard let there = others.first(where: { $0.connection.hostId == machine }), let sender = there.conversations[id], sender.deletedAt == nil else { continue }
                let title = sender.title.isEmpty ? String(localized: "另一个对话") : sender.title
                found[id] = "\(there.name) · " + (sender.isProject ? "\(there.placeName(sender.projectPath)) · \(title)" : title)
                continue
            }
            guard let sender = conversations[id], sender.deletedAt == nil else { continue }
            let title = sender.title.isEmpty ? String(localized: "另一个对话") : sender.title
            if sender.parentId == model.id || (sender.parentId != nil && sender.parentId == own?.parentId) {
                found[id] = String(localized: "子代理 · \(title)")
            } else if own?.parentId == id {
                found[id] = String(localized: "上层对话 · \(title)")
            } else {
                found[id] = sender.isProject ? "\(placeName(sender.projectPath)) · \(title)" : title
            }
        }
        return found
    }

    func linkedNames(in model: ConversationModel, others: [HostModel] = []) -> [String: String] {
        var found: [String: String] = [:]
        for item in model.items.values where item.kind.hasPrefix("x.") {
            guard let display = item.data["display"], let id = display["conversation"]?.string, found[id] == nil else { continue }
            let machine = display["machine"]?.string
            let host = machine.map { hostId in others.first { $0.connection.hostId == hostId } } ?? self
            guard let host, let linked = host.conversations[id], linked.deletedAt == nil else { continue }
            let title = linked.title.isEmpty ? String(localized: "新对话") : linked.title
            let name = linked.isProject ? "\(host.placeName(linked.projectPath)) · \(title)" : title
            found[id] = machine == nil ? name : "\(host.name) · \(name)"
        }
        return found
    }

    static func placeName(_ cwd: String?, names: [String: String] = [:]) -> String {
        guard let cwd, !cwd.isEmpty else { return String(localized: "聊天") }
        return names[cwd] ?? URL(fileURLWithPath: cwd).lastPathComponent
    }
}
