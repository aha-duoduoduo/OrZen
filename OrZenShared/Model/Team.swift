import Foundation
import OrZenKit

/// A project's conversations as its team (the Host's relay extension): who they are, grouped by
/// whether they need you, run or rest, and what each is responsible for; the board and the release
/// are read from the Host.
@MainActor
enum Team {
    enum Group: CaseIterable {
        /// Waiting for an answer, or its last turn failed.
        case needs
        case running
        case idle

        var name: String {
            switch self {
            case .needs: String(localized: "等你处理")
            case .running: String(localized: "运行中")
            case .idle: String(localized: "空闲")
            }
        }
    }

    /// The project's top conversations that are not archived, the coordinator first, then the
    /// latest active.
    static func members(of host: HostModel, cwd: String) -> [Conversation] {
        host.conversations.values
            .filter { $0.isProject && $0.cwd == cwd && $0.parentId == nil && $0.archivedAt == nil && $0.deletedAt == nil }
            .sorted { ($0.isCoordinator ? 1 : 0, $0.activityAt) > ($1.isCoordinator ? 1 : 0, $1.activityAt) }
    }

    static func group(_ conversation: Conversation) -> Group {
        switch conversation.status {
        case .waiting: .needs
        case .running: .running
        case .idle: conversation.lastTurnStatus == "failed" ? .needs : .idle
        }
    }

    /// A conversation's Harness and model, in words.
    static func runsOn(_ conversation: Conversation, host: HostModel) -> String {
        let agent = host.agents.first { $0.id == conversation.agent }
        let model = agent?.modelName(conversation.model) ?? conversation.model
        return [agent?.name ?? conversation.agent, model].compactMap { $0 }.joined(separator: " · ")
    }

    /// The board in the order it shows: by state, open first and done last, the latest first.
    static func ordered(_ tasks: [TeamTask]) -> [TeamTask] {
        tasks.sorted {
            let a = TeamTask.statuses.firstIndex(of: $0.status) ?? 0, b = TeamTask.statuses.firstIndex(of: $1.status) ?? 0
            return a != b ? a < b : $0.updatedAt > $1.updatedAt
        }
    }
}

extension HostModel {
    /// Whether this machine's Host keeps teams.
    var hasTeams: Bool { offers("relay.team") }
}
