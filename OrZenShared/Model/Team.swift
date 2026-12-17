import Foundation
import OrZenKit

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

    static func runsOn(_ conversation: Conversation, host: HostModel) -> String {
        let agent = host.agents.first { $0.id == conversation.agent }
        let model = agent?.modelName(conversation.model) ?? conversation.model
        return [agent?.name ?? conversation.agent, model].compactMap { $0 }.joined(separator: " · ")
    }

    static func ordered(_ tasks: [TeamTask]) -> [TeamTask] {
        tasks.sorted {
            let a = TeamTask.statuses.firstIndex(of: $0.status) ?? 0, b = TeamTask.statuses.firstIndex(of: $1.status) ?? 0
            return a != b ? a < b : $0.updatedAt > $1.updatedAt
        }
    }
}

extension HostModel {
    var hasTeams: Bool { offers("relay.team") }
}
