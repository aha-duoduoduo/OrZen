import OrZenKit
import SwiftUI

struct PromptLayers: Decodable, Sendable, Equatable {
    struct Template: Decodable, Sendable, Equatable, Identifiable {
        var agent: String
        var name: String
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

struct PromptComposition: Decodable, Sendable, Equatable {
    struct Block: Decodable, Sendable, Equatable, Identifiable {
        var id: String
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

struct AlignedRule: Decodable, Sendable, Equatable, Identifiable {
    var section: String
    var status: String
    var left: String?
    var right: String?
    var id: String { "\(section)\n\(left ?? "")\n\(right ?? "")" }
}

@MainActor @Observable
final class PromptsModel {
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

    var agents: [String] {
        let installed = Set(app.hosts.flatMap { $0.installedAgents.map(\.id) })
        return Self.order.filter(installed.contains)
    }

    func agentName(_ id: String) -> String {
        host.agent(id)?.name ?? Self.names[id] ?? id
    }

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

    func rules(_ agent: String) async -> (content: String, kept: Bool)? {
        guard let answer: RulesAnswer = try? await host.request("prompts.rules", ["agent": .string(agent)]) else { return nil }
        return (answer.content, answer.kept)
    }

    func compare(_ left: String, _ right: String) async -> [AlignedRule] {
        let answer: CompareAnswer? = try? await host.request("prompts.compare", ["left": .string(left), "right": .string(right)])
        return answer?.items ?? []
    }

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
