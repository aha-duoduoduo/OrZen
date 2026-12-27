import Foundation
import OrZenKit

@MainActor
struct ComposerSettings {
    let app: AppModel
    let host: HostModel?
    let conversation: Conversation?

    var isNew: Bool { conversation == nil }

    var agentId: String? { conversation?.agent ?? host.flatMap { app.draftAgent(on: $0)?.id } }
    var agent: AgentInfo? { agentId.flatMap { host?.agent($0) } }
    private var draft: Draft { agentId.map { app.draft.fitted(to: $0) } ?? app.draft }

    private func adopt() {
        if app.draft != draft { app.draft = draft }
    }

    var modelId: String? { isNew ? agent.map { $0.listed(draft.model) } ?? draft.model : conversation?.model }
    var effort: String? { isNew ? draft.effort : conversation?.effort }
    var shownEffort: String? { effort ?? chosenModel?.defaultEffort }

    func modelText(lastRun: String?) -> String {
        guard let agent else { return host?.isConnected == false ? String(localized: "未连接") : String(localized: "没有可用的 Agent") }
        if let modelId, modelId != "default" { return agent.modelName(modelId) ?? modelId }
        if let runs = chosenModel?.runs { return agent.modelName(runs) ?? runs }
        if let lastRun { return agent.modelName(lastRun) ?? lastRun }
        return chosenModel?.displayName ?? agent.name
    }

    var chosenModel: AgentModel? { agent.flatMap { agent in agent.model(modelId) ?? agent.defaultModel } }

    var efforts: [String]? {
        let efforts = chosenModel?.efforts?.filter { !["none", "off"].contains($0) }
        return efforts?.isEmpty == false ? efforts : nil
    }

    var fastNote: String? { chosenModel?.fast }

    var fastOn: Bool { isNew ? draft.fast == true : conversation?.fast == true }

    func toggleFast() {
        if isNew {
            adopt()
            app.draft.fast = !fastOn
        } else if let conversation, let host { host.update(conversation.id, ["forAgent": .string(conversation.agent), "fast": .bool(!fastOn)]) }
    }

    func choose(agent: String, model: String?) {
        if isNew {
            // Another agent starts from its own defaults: the model set for it in the settings
            // unless one was picked, and its effort.
            if agent != app.draft.agent {
                let start = host.map { app.startingChoice(for: agent, on: $0) }
                app.draft.permissionMode = nil
                app.draft.fast = nil
                app.draft.effort = start?.effort
                app.draft.agent = agent
                app.draft.model = model ?? start?.model
            } else {
                app.draft.model = model
            }
            remember { _ in }
        } else if let conversation, let host {
            Task { try? await host.changeModel(conversation, agent: agent, model: model) }
            remember { choice in
                if agent != choice.agent { choice.effort = nil }
                choice.agent = agent
                choice.model = model
            }
        }
    }

    func choose(effort: String?) {
        if isNew {
            adopt()
            app.draft.effort = effort
            remember { _ in }
        } else if let conversation, let host {
            host.update(conversation.id, ["forAgent": .string(conversation.agent), "effort": effort.map { .string($0) } ?? .null])
            remember { $0.effort = effort }
        }
    }

    private func remember(_ change: (inout ProjectChoice) -> Void) {
        let cwd = isNew ? app.draft.cwd : conversation.flatMap { $0.isProject && $0.parentId == nil ? $0.projectPath : nil }
        guard let host, let cwd, let agentId else { return }
        var choice = ProjectChoice(agent: agentId, model: modelId, effort: effort, usedAt: .now)
        change(&choice)
        app.remember(choice, host: host.id, cwd: cwd)
    }

    var permissionId: String? { isNew ? draft.permissionMode ?? agent?.defaultPermission : conversation?.permissionMode }

    func setPermission(_ id: String) {
        if isNew {
            adopt()
            app.draft.permissionMode = id
        } else if let conversation, let host {
            host.update(conversation.id, ["forAgent": .string(conversation.agent), "permissionMode": .string(id)])
        }
    }

    func nextPermission() {
        guard let agent else { return }
        let modes = agent.permissionModes.filter { !Self.isOpen($0.id) }
        guard modes.count > 1 else { return }
        let current = modes.firstIndex { $0.id == (permissionId ?? agent.permissionModes[0].id) } ?? -1
        setPermission(modes[(current + 1) % modes.count].id)
    }

    static func isOpen(_ mode: String) -> Bool { ["bypassPermissions", "full-access", "danger-full-access"].contains(mode) }

    static func openMode(of agent: AgentInfo) -> String? {
        let ids = agent.permissionModes.map(\.id)
        return ids.first(where: isOpen) ?? (agent.id == "pi" && ids.contains("default") ? "default" : nil)
    }

    static func effortName(_ value: String) -> String {
        switch value {
        case "minimal": String(localized: "最低")
        case "low": String(localized: "低")
        case "medium": String(localized: "中")
        case "high": String(localized: "高")
        case "xhigh": String(localized: "超高")
        case "max": String(localized: "最高")
        case "ultra": String(localized: "极高")
        case "none", "off": String(localized: "不思考")
        default: value
        }
    }

    struct ModelChoice: Equatable {
        var id: String
        var title: String
    }

    static func modelChoices(_ agent: AgentInfo, chosen: String?, chosenInFront: Bool = true) -> (recent: [ModelChoice], older: [ModelChoice], picked: String?) {
        let runs = agent.models.first { $0.id == "default" }?.runs
        let keep = runs != nil && chosen == runs ? "default" : chosen ?? agent.defaultModel?.id
        let (recent, older) = splitByVersion(agent, keeping: chosenInFront ? keep : agent.defaultModel?.id)
        func choice(_ model: AgentModel) -> ModelChoice {
            ModelChoice(id: model.id, title: model.id == "default" ? runs.flatMap { agent.modelName($0) } ?? model.displayName : model.displayName)
        }
        return (recent.filter { $0.id != runs }.map(choice), older.filter { $0.id != runs }.map(choice), keep)
    }

    static func splitByVersion(_ agent: AgentInfo, keeping chosen: String?) -> (recent: [AgentModel], older: [AgentModel]) {
        let models = agent.models
        if agent.hiddenModels != nil { return (models, []) }
        func parse(_ name: String) -> (family: String, version: [Int])? {
            let parts = name.split(separator: " ")
            guard parts.count == 2, parts[1].allSatisfy({ $0.isNumber || $0 == "." }) else { return nil }
            let version = parts[1].split(separator: ".").compactMap { Int($0) }
            return version.isEmpty ? nil : (String(parts[0]), version)
        }
        var newest: [String: [Int]] = [:]
        for model in models {
            guard let (family, version) = parse(model.displayName) else { continue }
            if newest[family].map({ version.lexicographicallyPrecedes($0) == false && version != $0 }) ?? true { newest[family] = version }
        }
        var recent: [AgentModel] = [], older: [AgentModel] = []
        for model in models {
            if let (family, version) = parse(model.displayName), newest[family] != version, model.id != chosen {
                older.append(model)
            } else {
                recent.append(model)
            }
        }
        return (recent, older)
    }
}
