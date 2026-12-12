import Foundation
import OrZenKit

/// What the composer chooses for the conversation it writes to: the agent and model, the reasoning
/// effort and fast mode, the permission mode. The open conversation's are changed on its Host at
/// once (for its next turn); on the new-conversation page they are the draft's. The Mac's composer
/// and the phone's read and change them the same way.
@MainActor
struct ComposerSettings {
    let app: AppModel
    let host: HostModel?
    /// The open conversation; nil on the new-conversation page.
    let conversation: Conversation?

    var isNew: Bool { conversation == nil }

    var agentId: String? { conversation?.agent ?? host.flatMap { app.draftAgent(on: $0)?.id } }
    var agent: AgentInfo? { agentId.flatMap { host?.agent($0) } }
    /// The new conversation's choices for the agent that starts it (`Draft.fitted`).
    private var draft: Draft { agentId.map { app.draft.fitted(to: $0) } ?? app.draft }

    /// A choice on the new page is for the agent shown: one standing in for the draft's becomes it.
    private func adopt() {
        if app.draft != draft { app.draft = draft }
    }

    // MARK: Agent and model

    var modelId: String? { isNew ? agent.map { $0.listed(draft.model) } ?? draft.model : conversation?.model }
    var effort: String? { isNew ? draft.effort : conversation?.effort }
    /// The effort chosen, else the one the model runs at by default.
    var shownEffort: String? { effort ?? chosenModel?.defaultEffort }

    /// The model the next turn runs, by name: the one chosen; for the agent's own default, the one
    /// the agent says it runs now (Claude Code's is Opus 5.5), else the model the last turn ran
    /// (`lastRun`, `claude-opus-5-5` is “Opus 5.5”). The agent shows by its mark beside it; one
    /// without models shows its own name.
    func modelText(lastRun: String?) -> String {
        guard let agent else { return host?.isConnected == false ? String(localized: "未连接") : String(localized: "没有可用的 Agent") }
        if let modelId, modelId != "default" { return agent.modelName(modelId) ?? modelId }
        if let runs = chosenModel?.runs { return agent.modelName(runs) ?? runs }
        if let lastRun { return agent.modelName(lastRun) ?? lastRun }
        return chosenModel?.displayName ?? agent.name
    }

    /// The chosen model, else the one the agent runs by default.
    var chosenModel: AgentModel? { agent.flatMap { agent in agent.model(modelId) ?? agent.defaultModel } }

    /// The efforts the chosen model takes. It always thinks: none and off are left out.
    var efforts: [String]? {
        let efforts = chosenModel?.efforts?.filter { !["none", "off"].contains($0) }
        return efforts?.isEmpty == false ? efforts : nil
    }

    /// The chosen model's fast mode, as its agent words the cost; nil when it has none.
    var fastNote: String? { chosenModel?.fast }

    var fastOn: Bool { isNew ? draft.fast == true : conversation?.fast == true }

    func toggleFast() {
        if isNew {
            adopt()
            app.draft.fast = !fastOn
        } else if let conversation, let host { host.update(conversation.id, ["fast": .bool(!fastOn)]) }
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
            host.update(conversation.id, ["effort": effort.map { .string($0) } ?? .null])
            remember { $0.effort = effort }
        }
    }

    /// What is chosen here is what the project starts with next, on the new page or in one of its
    /// conversations (a subagent's are its parent's business). The open conversation's values
    /// change on its Host after this, so `change` puts in the one just chosen.
    private func remember(_ change: (inout ProjectChoice) -> Void) {
        let cwd = isNew ? app.draft.cwd : conversation.flatMap { $0.isProject && $0.parentId == nil ? $0.projectPath : nil }
        guard let host, let cwd, let agentId else { return }
        var choice = ProjectChoice(agent: agentId, model: modelId, effort: effort, usedAt: .now)
        change(&choice)
        app.remember(choice, host: host.id, cwd: cwd)
    }

    // MARK: Permission

    var permissionId: String? { isNew ? draft.permissionMode ?? agent?.defaultPermission : conversation?.permissionMode }

    func setPermission(_ id: String) {
        if isNew {
            adopt()
            app.draft.permissionMode = id
        } else if let conversation, let host {
            host.update(conversation.id, ["permissionMode": .string(id)])
        }
    }

    /// The agent's next mode, round to the first; letting it do anything without asking is
    /// only ever chosen in the menu.
    func nextPermission() {
        guard let agent else { return }
        let modes = agent.permissionModes.filter { !Self.isOpen($0.id) }
        guard modes.count > 1 else { return }
        let current = modes.firstIndex { $0.id == (permissionId ?? agent.permissionModes[0].id) } ?? -1
        setPermission(modes[(current + 1) % modes.count].id)
    }

    /// Letting the agent do anything without asking is worth seeing at a glance.
    static func isOpen(_ mode: String) -> Bool { ["bypassPermissions", "full-access", "danger-full-access"].contains(mode) }

    /// The agent's mode that asks nothing: Claude Code's and Codex's 完全放开; Pi's own way of
    /// running, as only its ask mode asks.
    static func openMode(of agent: AgentInfo) -> String? {
        let ids = agent.permissionModes.map(\.id)
        return ids.first(where: isOpen) ?? (agent.id == "pi" && ids.contains("default") ? "default" : nil)
    }

    /// The reasoning effort as words: low, medium, high and beyond.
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

    /// A model as the choosers list it.
    struct ModelChoice: Equatable {
        var id: String
        var title: String
    }

    /// An agent's models to choose from: its default named by the model it runs (Claude Code's
    /// is Opus 5.5), which is then not listed again; the newest of each family in front, the rest
    /// older. `picked` is the one that shows as chosen. `chosenInFront`: an older one chosen is
    /// listed with the newest, where the older are folded away; a dial that shows them all keeps
    /// the order whatever is chosen, so taking one moves nothing.
    static func modelChoices(_ agent: AgentInfo, chosen: String?, chosenInFront: Bool = true) -> (recent: [ModelChoice], older: [ModelChoice], picked: String?) {
        let runs = agent.models.first { $0.id == "default" }?.runs
        let keep = runs != nil && chosen == runs ? "default" : chosen ?? agent.defaultModel?.id
        let (recent, older) = splitByVersion(agent, keeping: chosenInFront ? keep : agent.defaultModel?.id)
        func choice(_ model: AgentModel) -> ModelChoice {
            ModelChoice(id: model.id, title: model.id == "default" ? runs.flatMap { agent.modelName($0) } ?? model.displayName : model.displayName)
        }
        return (recent.filter { $0.id != runs }.map(choice), older.filter { $0.id != runs }.map(choice), keep)
    }

    /// Models named “Family 5.5” keep only the newest of each family in front; the chosen one
    /// stays in front too. Others (“GPT-6.1-Sol”, “Kimi K3”) are all kept, and so is every one of a
    /// list the user chose, renamed and ordered.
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
