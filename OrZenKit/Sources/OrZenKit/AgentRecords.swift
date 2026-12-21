import Foundation

public struct AgentModel: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var efforts: [String]?
    public var defaultEffort: String?
    public var fast: String?
    public var runs: String?
    public var `default`: Bool?

    public var displayName: String {
        id == "default" ? String(localized: "默认模型", bundle: .module, comment: "The model an agent picks by itself") : name
    }
}

public struct PermissionMode: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var name: String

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
    public var importable: Bool?
    public var usageWindows: Bool?
    public var modelChoice: Bool?

    enum CodingKeys: String, CodingKey {
        case importable = "import"
        case usageWindows, modelChoice
    }
}

public struct AgentLogin: Codable, Sendable, Equatable, Hashable {
    public var signedIn: Bool
    public var account: String?
    public var expiresAt: String?
}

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
    public var hiddenModels: [AgentModel]?
    public var permissionModes: [PermissionMode]
    public var capabilities: AgentCapabilities?
    public var options: [SettingSpec]?
    public var login: AgentLogin?
    public var setup: AgentSetup?
    /// Borrowed from another machine: its own name and that machine's. `name` has both.
    public var borrowed: Borrowed?

    public struct Borrowed: Codable, Sendable, Equatable, Hashable {
        public var name: String
        public var machine: String
    }

    public var defaultPermission: String? {
        options?.first { $0.key == "defaultPermissionMode" }?.value?.string ?? permissionModes.first?.id
    }

    /// Whether the settings and the composer offer it on the machine. An older Host does not say:
    /// it lists Claude Code, Codex and Pi installed or not, so one that starts or has a version is.
    public var isInstalled: Bool { installed ?? (available || version != nil) }

    public var defaultModel: AgentModel? { models.first { $0.default == true } ?? models.first }

    public func model(_ id: String?) -> AgentModel? {
        models.first { $0.id == id } ?? hiddenModels?.first { $0.id == id }
    }

    public func listed(_ model: String?) -> String? {
        guard let model else { return nil }
        return models.isEmpty || self.model(model) != nil ? model : nil
    }

    public func modelName(_ id: String?) -> String? {
        listedName(id) ?? id
    }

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

public struct AgentCommand: Codable, Sendable, Equatable, Hashable {
    public var name: String
    public var description: String?
    public var skill: Bool?
}

public struct CommandsResult: Codable, Sendable { public var commands: [AgentCommand] }
