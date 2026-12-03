import OrZenKit
import SwiftUI

/// What the prompts extension keeps, the same on every machine (docs/prompts.md).
struct PromptLayers: Decodable, Sendable, Equatable {
    struct Template: Decodable, Sendable, Equatable, Identifiable {
        var agent: String
        var name: String
        /// `append`, or `replace` (Pi's only).
        var mode: String
        var content: String
        var models: [String]
        var id: String { "\(agent)\n\(name)" }
    }

    var rules: [String: String]
    var harness: [String: String]
    var templates: [Template]

    static func modeName(_ mode: String) -> String {
        mode == "replace" ? String(localized: "替换全局规则") : String(localized: "追加")
    }
}

/// A machine's rules file for an agent: whether the agent runs there, how many items it has, and
/// whether it is as kept.
struct PromptFile: Decodable, Sendable, Equatable {
    var agent: String
    var available: Bool
    var lines: Int?
    var kept: Bool
}

struct PromptMachine: Decodable, Sendable, Identifiable {
    var machine: String
    var name: String
    var online: Bool
    var files: [PromptFile]?
    var id: String { machine }
}

/// What a model gets, part by part in order, and what is said twice.
struct PromptComposition: Decodable, Sendable, Equatable {
    struct Block: Decodable, Sendable, Equatable, Identifiable {
        var id: String
        /// `builtin`, `rules`, `orzen`, `harness` or `model`.
        var layer: String
        var title: String
        var text: String?
        var locked: Bool
    }

    struct Place: Decodable, Sendable, Equatable {
        var part: String
        var line: String
    }

    struct Repeat: Decodable, Sendable, Equatable {
        var a: Place
        var b: Place
    }

    var model: String?
    var blocks: [Block]
    var repeats: [Repeat]
}

/// Two agents' rules item by item.
struct AlignedRule: Decodable, Sendable, Equatable, Identifiable {
    var section: String
    /// `same`, `changed`, `left` or `right`.
    var status: String
    var left: String?
    var right: String?
    var id: String { "\(section)\n\(left ?? "")\n\(right ?? "")" }
}

/// The prompts page's data for one machine and the agent and model chosen on it.
@MainActor @Observable
final class PromptsModel {
    /// The agents whose prompts can be layered here, in the order the page offers them, and their
    /// names for one no machine has.
    static let order = ["claude-code", "codex", "pi", "antigravity", "opencode", "deepseek"]
    private static let names = ["claude-code": "Claude Code", "codex": "Codex", "pi": "Pi", "antigravity": "Antigravity", "opencode": "OpenCode", "deepseek": "DeepSeek"]

    let host: HostModel
    private let app: AppModel
    var agent = "claude-code"
    var model: String?
    private(set) var layers: PromptLayers?
    private(set) var machines: [PromptMachine] = []
    private(set) var composition: PromptComposition?
    /// Asked for at least once: nothing to show after it means the machine did not answer.
    private(set) var composed = false
    var error: String?

    init(host: HostModel, app: AppModel) {
        self.host = host
        self.app = app
        agent = agents.first { host.agent($0)?.isInstalled == true } ?? agents.first ?? "claude-code"
    }

    /// The agents installed on any of the machines: the prompts are the same on every one.
    var agents: [String] {
        let installed = Set(app.hosts.flatMap { $0.installedAgents.map(\.id) })
        return Self.order.filter(installed.contains)
    }

    /// An agent's name: as this machine's Host says it, else its own, for one not here.
    func agentName(_ id: String) -> String {
        host.agent(id)?.name ?? Self.names[id] ?? id
    }

    /// The agent's models on this machine, the default first chosen.
    var models: [AgentModel] { host.agent(agent)?.models ?? [] }
    var modelId: String? { model ?? (models.first { $0.default == true } ?? models.first)?.id }

    func load() async {
        async let layers: Loaded = host.request("prompts.get")
        async let machines: MachinesList = host.request("prompts.machines")
        do {
            self.layers = try await layers.layers
            self.machines = (try? await machines.machines) ?? []
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
        await compose()
    }

    func compose() async {
        var params: [String: JSONValue] = ["agent": .string(agent)]
        if let modelId { params["model"] = .string(modelId) }
        composition = try? await host.request("prompts.compose", params)
        composed = true
    }

    /// The agent's rules as they stand, and whether OrZen keeps them.
    func rules(_ agent: String) async -> (content: String, kept: Bool)? {
        guard let answer: RulesAnswer = try? await host.request("prompts.rules", ["agent": .string(agent)]) else { return nil }
        return (answer.content, answer.kept)
    }

    func compare(_ left: String, _ right: String) async -> [AlignedRule] {
        let answer: CompareAnswer? = try? await host.request("prompts.compare", ["left": .string(left), "right": .string(right)])
        return answer?.items ?? []
    }

    /// Changes something by the Host's method, named whole so the list of methods the apps call
    /// finds it, and reads everything again; the Host's refusal, as it words it.
    func change(_ method: String, _ params: [String: JSONValue]) async -> String? {
        do {
            let _: JSONValue = try await host.request(method, params)
            await load()
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    private struct Loaded: Decodable { var layers: PromptLayers }
    private struct MachinesList: Decodable { var machines: [PromptMachine] }
    private struct RulesAnswer: Decodable { var content: String; var kept: Bool }
    private struct CompareAnswer: Decodable { var items: [AlignedRule] }
}

extension PromptComposition.Block {
    /// What the part is, in the user's words: OrZen's by what it is for.
    var name: String {
        switch layer {
        case "builtin": title
        case "rules": title
        case "harness": String(localized: "你的规则")
        case "orzen": ExtensionsSection.titles[title] ?? title
        default: String(localized: "模板“\(title)”")
        }
    }
}
