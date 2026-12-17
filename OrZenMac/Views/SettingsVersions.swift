import OrZenKit
import SwiftUI

struct AgentVersion: Decodable, Sendable, Identifiable {
    var id: String
    var name: String
    var version: String?
    var latest: String?
    var checked: Bool
    var runnable: Bool
    var installable: Bool
    /// `idle`, `installing` or `failed`.
    var state: String
    var error: String?

    var canAct: Bool {
        state != "installing" && runnable && latest != nil && version != latest && (version != nil || installable)
    }
}

private struct AgentVersions: Decodable, Sendable {
    var agents: [AgentVersion]
}

@MainActor @Observable
final class VersionsModel {
    private(set) var versions: [String: [String: AgentVersion]] = [:]
    private(set) var asked: Set<String> = []
    private var watching = false

    static let agents = [(id: "claude-code", name: "Claude Code"), (id: "codex", name: "Codex"), (id: "pi", name: "Pi"), (id: "antigravity", name: "Antigravity"), (id: "opencode", name: "OpenCode"), (id: "deepseek", name: "DeepSeek")]

    func load(_ hosts: [HostModel]) async {
        await hosts.filter(\.isConnected).ask { try? await $0.request("agent-updates.status") as AgentVersions } answered: { host, answer in
            versions[host.id] = answer.map { Dictionary(uniqueKeysWithValues: $0.agents.map { ($0.id, $0) }) }
            asked.insert(host.id)
        }
    }

    func install(_ agent: String, on targets: [HostModel], _ hosts: [HostModel]) {
        for host in targets {
            versions[host.id]?[agent]?.state = "installing"
            versions[host.id]?[agent]?.error = nil
            Task {
                do {
                    let _: JSONValue = try await host.request("agent-updates.install", ["agent": .string(agent)])
                } catch {
                    versions[host.id]?[agent]?.state = "failed"
                    versions[host.id]?[agent]?.error = error.localizedDescription
                }
            }
        }
        guard !watching else { return }
        watching = true
        Task {
            repeat {
                try? await Task.sleep(for: .seconds(2))
                await load(hosts)
            } while versions.values.contains { $0.values.contains { $0.state == "installing" } }
            watching = false
        }
    }
}
