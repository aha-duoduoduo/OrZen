import Foundation

/// Which harnesses appear in the composer's picker for one Host: at most `limit` (4), kept in the
/// Host's shared preferences (`composerHarnesses`). When not set yet, the first `limit` available
/// harnesses are shown (in the Host's order), filled out with unavailable ones if fewer than
/// `limit` are available. The order in the picker always follows the Host's own list.
public enum ComposerHarnesses {
    public static let limit = 4

    /// The harnesses to show in the composer's picker, in the Host's order, at most `limit`.
    /// When `chosen` is nil (or matches none of `agents`), falls back to the default selection.
    public static func shown(in agents: [AgentInfo], chosen: [String]?) -> [AgentInfo] {
        guard !agents.isEmpty else { return [] }
        if let chosen {
            let wanted = Set(chosen)
            let matched = agents.filter { wanted.contains($0.id) }
            if !matched.isEmpty {
                return Array(matched.prefix(limit))
            }
        }
        return defaults(in: agents)
    }

    /// The default selection when the user has not chosen: up to `limit` harnesses, preferring
    /// available ones first so uninstalled built-in harnesses do not crowd out installed ones,
    /// then returned in the Host's own order.
    public static func defaults(in agents: [AgentInfo]) -> [AgentInfo] {
        guard agents.count > limit else { return agents }
        let available = agents.filter(\.available)
        let pickedIds: Set<String>
        if available.count >= limit {
            pickedIds = Set(available.prefix(limit).map(\.id))
        } else {
            let rest = agents.filter { !$0.available }.prefix(limit - available.count)
            pickedIds = Set(available.map(\.id) + rest.map(\.id))
        }
        return agents.filter { pickedIds.contains($0.id) }
    }

    /// Toggles `agentId` on or off relative to the currently shown harnesses in `agents`.
    /// Returns the updated ID list (in `agents` order) to save, or nil if the change is disallowed
    /// (turning off the last remaining harness, turning on past `limit`, or an unknown `agentId`).
    public static func toggled(_ agentId: String, on: Bool, in agents: [AgentInfo], chosen: [String]?) -> [String]? {
        guard agents.contains(where: { $0.id == agentId }) else { return nil }
        var ids = shown(in: agents, chosen: chosen).map(\.id)
        if on {
            guard !ids.contains(agentId), ids.count < limit else { return nil }
            ids.append(agentId)
        } else {
            guard ids.contains(agentId), ids.count > 1 else { return nil }
            ids.removeAll { $0 == agentId }
        }
        let wanted = Set(ids)
        return agents.map(\.id).filter { wanted.contains($0) }
    }
}
