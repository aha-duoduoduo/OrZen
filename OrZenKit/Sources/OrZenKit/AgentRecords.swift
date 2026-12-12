import Foundation

// The agents a Host offers (`agents.list`): their models, permission modes and commands.

public struct AgentModel: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var efforts: [String]?
    /// The effort it runs at when none is chosen.
    public var defaultEffort: String?
    /// The model runs faster on request, for more of the plan's usage: what that costs, in the
    /// agent's words.
    public var fast: String?
    /// Another of the list this one stands for now, such as Claude Code's default: the model it runs.
    public var runs: String?
    /// The one a conversation runs when none is chosen, when the agent says which.
    public var `default`: Bool?

    /// The name to show: the agent's own default model is named in the app's language, not as
    /// the agent words it ("Default (recommended)").
    public var displayName: String {
        id == "default" ? String(localized: "默认模型", bundle: .module, comment: "The model an agent picks by itself") : name
    }
}

public struct PermissionMode: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String

    /// The mode in the app's language, for the agents OrZen knows; another agent's mode in the
    /// Host's own words.
    public func displayName(agent: String) -> String { Self.known[agent + "/" + id] ?? name }

    private static let known: [String: String] = {
        let ask = String(localized: "逐项确认", bundle: .module)
        let open = String(localized: "完全放开", bundle: .module)
        return [
            "claude-code/default": ask,
            "claude-code/acceptEdits": String(localized: "自动接受修改", bundle: .module),
            "claude-code/plan": String(localized: "先出计划", bundle: .module),
            "claude-code/auto": String(localized: "自动判断", bundle: .module),
            "claude-code/bypassPermissions": open,
            "codex/default": String(localized: "按 Codex 设置", bundle: .module),
            "codex/read-only": String(localized: "只读", bundle: .module),
            "codex/auto": String(localized: "工作目录内自动", bundle: .module),
            "codex/full-access": open,
            "pi/default": String(localized: "直接执行", bundle: .module),
            "pi/ask": ask
        ]
    }()
}

public struct AgentCapabilities: Codable, Sendable, Equatable, Hashable {
    /// The agent's own sessions on that machine can be imported.
    public var importable: Bool?
    /// The account supplies usage windows, even before their figures are read.
    public var usageWindows: Bool?
    /// Which of its models OrZen offers, their names and order are chosen in the settings.
    public var modelChoice: Bool?

    enum CodingKeys: String, CodingKey {
        case importable = "import"
        case usageWindows, modelChoice
    }
}

/// An agent's sign-in on a machine: Claude Code's claude.ai one ends some 30 days after it is made.
public struct AgentLogin: Codable, Sendable, Equatable, Hashable {
    public var signedIn: Bool
    public var account: String?
    public var expiresAt: String?
}

/// What a terminal needs for an agent whose desktop app is on the Mac without its CLI, by the
/// commands its maker gives.
public struct AgentSetup: Codable, Sendable, Equatable, Hashable {
    public enum Missing: String, Codable, Sendable { case program, signIn }
    public var missing: Missing
    public var install: String
    public var signIn: String?
}

public struct AgentInfo: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var available: Bool
    /// Its program is on the machine, or it runs from another one, whether it starts or not (not
    /// signed in), as the Host says (2026-12-04).
    public var installed: Bool?
    public var reason: String?
    public var version: String?
    public var models: [AgentModel]
    /// The ones the user left out of `models`. Present, even empty, once a choice is saved: the
    /// list is then the user's own, shown whole and in their order.
    public var hiddenModels: [AgentModel]?
    public var permissionModes: [PermissionMode]
    public var capabilities: AgentCapabilities?
    /// How its adapter runs it on the machine, as the user may set it, with the values there.
    public var options: [SettingSpec]?
    /// Its own sign-in on the machine, for an agent whose sign-in runs out.
    public var login: AgentLogin?
    /// Its maker's desktop app is on the Mac while the CLI OrZen runs is not, or is not signed in.
    public var setup: AgentSetup?

    /// The permission mode its new conversations start in, as set on the machine (`options`).
    public var defaultPermission: String? {
        options?.first { $0.key == "defaultPermissionMode" }?.value?.string ?? permissionModes.first?.id
    }

    /// Whether the settings and the composer offer it on the machine. An older Host does not say:
    /// it lists Claude Code, Codex and Pi installed or not, so one that starts or has a version is.
    public var isInstalled: Bool { installed ?? (available || version != nil) }

    /// The model a conversation runs when none is chosen: the one the agent names, else its first.
    public var defaultModel: AgentModel? { models.first { $0.default == true } ?? models.first }

    /// A model by its id, offered or not: a conversation may run one left out of the list.
    public func model(_ id: String?) -> AgentModel? {
        models.first { $0.id == id } ?? hiddenModels?.first { $0.id == id }
    }

    /// A model remembered for a new conversation, while the agent still has it: one renamed or
    /// removed since (Pi's providers change) leaves the choice to the agent.
    public func listed(_ model: String?) -> String? {
        guard let model else { return nil }
        return models.isEmpty || self.model(model) != nil ? model : nil
    }

    /// A model's display name, or its id when the list has no such model.
    public func modelName(_ id: String?) -> String? {
        listedName(id) ?? id
    }

    /// A model's display name in the list, nil when the list has no such model. Turns record the
    /// resolved model (`claude-haiku-5-5`) while the list offers aliases (`haiku`, named
    /// "Haiku 5.5"), so a name that ends the id also matches.
    public func listedName(_ id: String?) -> String? {
        guard let id else { return nil }
        if let exact = model(id) { return exact.displayName }
        let wanted = Self.slug(id)
        return (models + (hiddenModels ?? [])).first { model in
            let name = Self.slug(model.name)
            return !name.isEmpty && (wanted == name || wanted.hasSuffix("-" + name))
        }?.displayName
    }

    static func slug(_ text: String) -> String {
        text.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: "-")
    }
}

public struct AgentsList: Codable, Sendable { public var agents: [AgentInfo] }

/// A command the agent runs when a message starts with `/name`.
public struct AgentCommand: Codable, Sendable, Equatable, Hashable {
    public var name: String
    public var description: String?
    /// One of the Skills the agent loads, not the agent's own command.
    public var skill: Bool?
}

public struct CommandsResult: Codable, Sendable { public var commands: [AgentCommand] }
