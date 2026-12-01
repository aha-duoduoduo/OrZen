import Foundation

// A project's conversations as a team (the Host's relay extension): each conversation's role comes
// with the conversation (`Conversation.role`); the board and the release come from `relay.team`.

/// A project's task board and who is releasing it, and the name a conversation made its
/// coordinator takes, as the user chose in the settings.
public struct TeamBoard: Decodable, Sendable, Equatable {
    public var tasks: [TeamTask]
    public var release: TeamRelease?
    public var coordinatorName: String?

    public init(tasks: [TeamTask] = [], release: TeamRelease? = nil, coordinatorName: String? = nil) {
        self.tasks = tasks; self.release = release; self.coordinatorName = coordinatorName
    }
}

/// A task on a project's board: `open`, `claimed`, `blocked` or `done`, for one conversation and
/// claimed by one, with a note and the release it goes out in.
public struct TeamTask: Decodable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var details: String
    /// The conversation it is for.
    public var assignee: String?
    public var status: String
    /// The conversation that claimed it.
    public var owner: String?
    public var note: String
    public var release: String?
    /// A conversation, or `user`.
    public var createdBy: String
    public var updatedAt: String

    /// In the order a board shows them.
    public static let statuses = ["open", "claimed", "blocked", "done"]

    enum CodingKeys: String, CodingKey {
        case id, title, details, assignee = "for", status, owner, note, release, createdBy, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        details = try c.decodeIfPresent(String.self, forKey: .details) ?? ""
        assignee = try c.decodeIfPresent(String.self, forKey: .assignee)
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "open"
        owner = try c.decodeIfPresent(String.self, forKey: .owner)
        note = try c.decodeIfPresent(String.self, forKey: .note) ?? ""
        release = try c.decodeIfPresent(String.self, forKey: .release)
        createdBy = try c.decodeIfPresent(String.self, forKey: .createdBy) ?? "user"
        updatedAt = try c.decodeIfPresent(String.self, forKey: .updatedAt) ?? ""
    }

    /// In this conversation's hands and not done.
    public func held(by conversationId: String) -> Bool {
        status != "done" && (assignee == conversationId || owner == conversationId)
    }

    /// A state in words.
    public static func name(_ status: String) -> String {
        switch status {
        case "claimed": String(localized: "已认领", bundle: .module)
        case "blocked": String(localized: "受阻", bundle: .module)
        case "done": String(localized: "已完成", bundle: .module)
        default: String(localized: "待做", bundle: .module)
        }
    }
}

/// A conversation releasing its project now, since when, and what.
public struct TeamRelease: Decodable, Sendable, Equatable {
    public var conversationId: String
    public var title: String
    public var since: String
    public var note: String?
}
