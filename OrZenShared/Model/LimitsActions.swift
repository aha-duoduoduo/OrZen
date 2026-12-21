import Foundation
import OrZenKit

struct LimitsAccount: Identifiable {
    var id: String
    var host: HostModel
    var agent: String
    var name: String
    /// Its name by its usage rings: borrowed, without the machine it is borrowed from, which
    /// `machine` names (the user's, 2026-12-19).
    var label: String
    var machine: String?
    var limits: AgentLimits

    /// The accounts these machines report that have any window, in the order the usage rings are
    /// arranged in (the user's, 2026-11-29: settings lists them as the rings above them go).
    @MainActor static func all(_ hosts: [HostModel], display: LimitsDisplay? = nil) -> [LimitsAccount] {
        let reports: [HostLimits<HostModel>] = hosts.flatMap { host in
            host.limits.compactMap { entry in
                guard !(entry.limits?.windows ?? []).isEmpty else { return nil }
                let borrowed = host.agent(entry.agent)?.borrowed
                let source: String
                if let lender = borrowed?.machine {
                    if let local = hosts.first(where: { $0.name == lender && $0.agent(entry.agent)?.borrowed == nil }) {
                        source = "host:\(local.id)"
                    } else {
                        source = "machine:\(lender)"
                    }
                } else {
                    source = "host:\(host.id)"
                }
                return HostLimits(host: host, entry: entry, borrowed: borrowed != nil, source: source)
            }
        }
        let grouped = LimitsEntry.perAccountByHost(reports)
        var agents: [String] = []
        for item in grouped where !agents.contains(item.entry.agent) { agents.append(item.entry.agent) }
        let order = (display ?? hosts.limitsDisplay).arranged(agents)
        let place = Dictionary(uniqueKeysWithValues: order.enumerated().map { ($1, $0) })
        let arranged = grouped.enumerated().sorted { (place[$0.element.entry.agent] ?? 0, $0.offset) < (place[$1.element.entry.agent] ?? 0, $1.offset) }.map(\.element)
        return arranged.compactMap { item in
            guard let limits = item.entry.limits else { return nil }
            let hasLocal = !item.borrowed || hosts.contains { $0.agent(item.entry.agent)?.isInstalled == true && $0.agent(item.entry.agent)?.borrowed == nil }
            let borrowed = hasLocal ? nil : item.host.agent(item.entry.agent)?.borrowed
            let rawName = item.host.agentName(item.entry.agent)
            let ownName = item.host.agent(item.entry.agent)?.borrowed?.name ?? rawName
            var name = hasLocal ? ownName : rawName
            var label = ownName
            if arranged.filter({ $0.entry.agent == item.entry.agent }).count > 1, let account = limits.account?.label {
                name += " · \(account)"
                label += " · \(account)"
            }
            return LimitsAccount(id: item.key, host: item.host, agent: item.entry.agent, name: name, label: label, machine: borrowed?.machine, limits: limits)
        }
    }
}

/// What settings does with an agent's limits, on the Mac and the phone alike: asks for Claude's
/// resets (`query`) and uses a reset once confirmed (`use`), one at a time, saying what came of it
/// when it was not what was asked.
@MainActor @Observable
final class LimitsActions {
    private(set) var busy: String?
    var notice: String?
    var confirming: Pending?

    struct Pending: Identifiable {
        var host: HostModel
        var agent: String
        var reset: LimitReset
        var restores: String
        var id: String { reset.id }
        var title: String { String(localized: "使用\(reset.label ?? String(localized: "重置"))？") }
    }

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
