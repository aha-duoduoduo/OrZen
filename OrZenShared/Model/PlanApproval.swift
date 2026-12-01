import Foundation
import OrZenKit

/// The mode an approved plan goes on in, remembered for each agent; at first the one that edits
/// without asking, as Claude Code's own prompt offers first.
enum PlanApproval {
    struct Mode: Identifiable, Hashable { var id: String; var name: String; var open: Bool }
    struct Options: Hashable { var agent: String; var modes: [Mode]; var chosen: String }

    /// The mode is remembered for the agent, not for each conversation.
    private static func key(_ agent: String) -> String { "orzen.planMode.\(agent)" }

    /// The modes a conversation's plan can go on in, as its card and ⌘↩ offer them.
    @MainActor static func options(for conversation: Conversation?, on host: HostModel) -> Options? {
        guard let agent = conversation.flatMap({ host.agent($0.agent) }) else { return nil }
        let modes = agent.permissionModes.filter { $0.id != "plan" }.map {
            Mode(id: $0.id, name: $0.displayName(agent: agent.id), open: ComposerSettings.isOpen($0.id))
        }
        guard !modes.isEmpty else { return nil }
        let saved = UserDefaults.standard.string(forKey: key(agent.id)).flatMap { id in modes.first { $0.id == id } }
        let chosen = saved ?? modes.first { $0.id == "acceptEdits" } ?? modes[0]
        return Options(agent: agent.id, modes: modes, chosen: chosen.id)
    }

    static func remember(_ mode: String, agent: String) { UserDefaults.standard.set(mode, forKey: key(agent)) }
}
