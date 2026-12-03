import OrZenKit
import SwiftUI

/// An agent on one machine (`agent-updates.status`).
struct AgentVersion: Decodable, Sendable, Identifiable {
    var id: String
    var name: String
    var version: String?
    var latest: String?
    /// The newest could be looked up; a network that keeps it shut is not a failure.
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

/// Each agent's version on each machine, and bringing them up to date. The app reaches every machine;
/// each Host knows only its own.
@MainActor @Observable
final class VersionsModel {
    /// By machine, then agent.
    private(set) var versions: [String: [String: AgentVersion]] = [:]
    /// Machines that answered or could not, which until then says nothing about them.
    private(set) var asked: Set<String> = []
    private var watching = false

    /// The agents whose versions the machines page lists, in this order.
    static let agents = [(id: "claude-code", name: "Claude Code"), (id: "codex", name: "Codex"), (id: "pi", name: "Pi"), (id: "antigravity", name: "Antigravity"), (id: "opencode", name: "OpenCode"), (id: "deepseek", name: "DeepSeek")]

    /// Each machine's, as it answers.
    func load(_ hosts: [HostModel]) async {
        await hosts.filter(\.isConnected).ask { try? await $0.request("agent-updates.status") as AgentVersions } answered: { host, answer in
            versions[host.id] = answer.map { Dictionary(uniqueKeysWithValues: $0.agents.map { ($0.id, $0) }) }
            asked.insert(host.id)
        }
    }

    /// Starts each of these, and follows them until they are done.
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
