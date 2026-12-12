import Foundation
import OrZenKit

/// The agents' account limits the usage rings show: read when connected and every 5 minutes, and
/// as the Host pushes each read it makes (an agent's tool asking, another device refreshing).
extension HostModel {
    /// Uses one of an agent's account resets: what it did, the limits shown read again after it.
    func resetLimits(agent: String, reset: String) async throws -> String {
        let result: LimitsResetResult = try await connection.request("limits.reset", ["agent": .string(agent), "reset": .string(reset)])
        if let limits = result.limits, let index = self.limits.firstIndex(where: { $0.agent == agent }) { self.limits[index].limits = limits }
        return result.outcome
    }

    /// Asks for an agent's resets now (Claude's are asked for only then); the limits shown are the
    /// ones read after it.
    func queryResets(agent: String) async throws {
        let result: LimitsQueryResult = try await connection.request("limits.queryResets", ["agent": .string(agent)])
        if let limits = result.limits, let index = self.limits.firstIndex(where: { $0.agent == agent }) { self.limits[index].limits = limits }
    }

    func refreshLimits() {
        limitsTask?.cancel()
        limitsTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                if let result: LimitsResult = try? await self.connection.request("limits.get") { self.limits = result.agents }
                try? await Task.sleep(for: .seconds(300))
            }
        }
    }

    /// A read the Host pushed (`limits.changed`): shown at once.
    func keepPushedLimits(_ data: JSONValue?) {
        guard let data, let encoded = try? JSONEncoder().encode(data), let entry = try? JSONDecoder().decode(LimitsEntry.self, from: encoded) else { return }
        if let index = limits.firstIndex(where: { $0.agent == entry.agent }) { limits[index] = entry } else { limits.append(entry) }
    }
}

extension AppModel {
    /// Which agents' usage rings show and in what order: the newest any machine keeps.
    var limitsDisplay: LimitsDisplay { hosts.limitsDisplay }

    /// Sets which usage rings show and their order, on every machine reached.
    func changeLimitsDisplay(order: [String], hidden: [String]) {
        let display = LimitsDisplay(order: order, hidden: hidden, at: ISO8601DateFormatter().string(from: Date()))
        for host in hosts { host.shareLimitsDisplay(display) }
    }

    /// The agents with usage rings, each once, in the order chosen: what settings lists to arrange.
    var limitsAgents: [(id: String, name: String)] {
        var names: [String: String] = [:]
        var agents: [String] = []
        for host in hosts {
            for entry in host.limits where !(entry.limits?.windows ?? []).isEmpty && names[entry.agent] == nil {
                names[entry.agent] = host.agentName(entry.agent)
                agents.append(entry.agent)
            }
        }
        return limitsDisplay.arranged(agents).map { (id: $0, name: names[$0] ?? $0) }
    }
}

extension [HostModel] {
    /// Which agents' usage rings show and in what order: the newest these machines keep.
    @MainActor var limitsDisplay: LimitsDisplay {
        compactMap(\.limitsDisplay).max { $0.at < $1.at } ?? LimitsDisplay()
    }
}
