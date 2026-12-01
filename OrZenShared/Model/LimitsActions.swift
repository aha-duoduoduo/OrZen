import Foundation
import OrZenKit

/// An agent's account as the settings and the phone's menu show its limits: one account once,
/// whatever machines report it (the latest report), with the machine that reported it, which acts
/// for it, and the name it goes by: the agent's, the account's added when the agent has more than
/// one (audit 2026-11-18: this was written out three times).
struct LimitsAccount: Identifiable {
    var host: HostModel
    var agent: String
    var name: String
    var limits: AgentLimits
    var id: String { "\(host.id) \(agent)" }

    /// The accounts these machines report that have any window, in the order the usage rings are
    /// arranged in (the user's, 2026-11-29: settings lists them as the rings above them go).
    @MainActor static func all(_ hosts: [HostModel]) -> [LimitsAccount] {
        let entries = LimitsEntry.perAccount(hosts.flatMap(\.limits).filter { !($0.limits?.windows ?? []).isEmpty })
        var agents: [String] = []
        for entry in entries where !agents.contains(entry.agent) { agents.append(entry.agent) }
        let place = Dictionary(uniqueKeysWithValues: hosts.limitsDisplay.arranged(agents).enumerated().map { ($1, $0) })
        let arranged = entries.enumerated().sorted { (place[$0.element.agent] ?? 0, $0.offset) < (place[$1.element.agent] ?? 0, $1.offset) }.map(\.element)
        return arranged.compactMap { entry in
            guard let limits = entry.limits,
                  let host = hosts.first(where: { $0.limits.contains { $0.agent == entry.agent && $0.limits == limits } }) else { return nil }
            var name = host.agentName(entry.agent)
            // Only with more than one account of an agent is there anything to tell apart.
            if entries.filter({ $0.agent == entry.agent }).count > 1, let account = limits.account?.label { name += " · \(account)" }
            return LimitsAccount(host: host, agent: entry.agent, name: name, limits: limits)
        }
    }
}

/// What settings does with an agent's limits, on the Mac and the phone alike: asks for Claude's
/// resets (`query`) and uses a reset once confirmed (`use`), one at a time, saying what came of it
/// when it was not what was asked.
@MainActor @Observable
final class LimitsActions {
    /// What is being done: `query|<agent>` or the reset's id.
    private(set) var busy: String?
    /// What to tell, as an alert.
    var notice: String?
    /// The reset waiting for its confirmation.
    var confirming: Pending?

    struct Pending: Identifiable {
        var host: HostModel
        var agent: String
        var reset: LimitReset
        /// What it fills up again, as the confirmation says.
        var restores: String
        var id: String { reset.id }
        var title: String { String(localized: "使用\(reset.label ?? String(localized: "重置"))？") }
    }

    /// The agents whose resets are open in settings.
    var opened: Set<String> = []

    func isQuerying(_ agent: String) -> Bool { busy == "query|\(agent)" }
    func isUsing(_ reset: LimitReset) -> Bool { busy == reset.id }

    func query(_ host: HostModel, agent: String) {
        guard busy == nil else { return }
        busy = "query|\(agent)"
        Task {
            do { try await host.queryResets(agent: agent) } catch { notice = error.localizedDescription }
            busy = nil
        }
    }

    func use(_ pending: Pending) {
        guard busy == nil else { return }
        busy = pending.reset.id
        Task {
            do {
                notice = LimitsResetResult.notice(try await pending.host.resetLimits(agent: pending.agent, reset: pending.reset.id))
            } catch {
                notice = error.localizedDescription
            }
            busy = nil
        }
    }
}
