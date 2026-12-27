import Foundation

public struct HostIdentity: Codable, Sendable, Equatable, Hashable {
    public var id: String
    public var name: String
    public var version: String
    public var `protocol`: Int
    public var platform: String?
}

public struct HelloResult: Codable, Sendable {
    public var host: HostIdentity
    public var seq: Int
    public var methods: [String]
    public var updates: Bool?
    public var update: UpdateOutcome?
    public var latest: SourceCommit?
    public var device: String?
}

public struct SourceCommit: Codable, Sendable, Equatable {
    public var commit: String
    public var date: String
    public var checkout: Bool?
}

public struct LatestResult: Codable, Sendable {
    public var latest: SourceCommit?
}

public struct UpdateOutcome: Codable, Sendable, Equatable {
    public var id: String
    public var from: String
    public var to: String
    public var result: String
    public var reason: String?
    public var hot: Bool?

    public var broughtNothing: Bool {
        result == "committed" && from.split(separator: "-").last == to.split(separator: "-").last
    }
}

public struct UpdateStatus: Codable, Sendable, Equatable {
    /// `idle`, `staging`, `switching`, `done` (ended without a restart, as `outcome` says) or `failed`.
    public var status: String
    public var id: String?
    public var step: String?
    public var error: String?
    public var outcome: UpdateOutcome?
}

public struct IconCandidate: Codable, Sendable, Equatable {
    public var path: String
    public var mimeType: String
    public var size: Int
    public var modifiedAt: String
}

public struct IconCandidates: Codable, Sendable {
    public var candidates: [IconCandidate]
}

public struct FileChunk: Codable, Sendable {
    public var name: String?
    public var mimeType: String?
    public var size: Int?
    public var data: String
    public var nextOffset: Int?
}

public struct TaskNode: Codable, Sendable, Equatable, Hashable {
    public struct Worktree: Codable, Sendable, Equatable, Hashable {
        public var path: String
        public var branch: String
    }
    public var conversationId: String
    public var parentId: String?
    public var title: String
    public var role: String?
    public var agent: String
    public var model: String?
    public var status: ConversationStatus
    public var result: String
    public var worktree: Worktree?
}

public struct MergeResult: Codable, Sendable {
    public var merged: Bool
    public var conflicts: [String]
}

public struct CheckpointFile: Codable, Sendable, Equatable, Hashable {
    public var path: String
    public var status: String?
}

public struct RestoreResult: Codable, Sendable {
    /// A conversation whose work in the background may still write in the folder.
    public struct Working: Codable, Sendable, Equatable {
        public var id: String
        public var title: String
    }

    public var files: [CheckpointFile]
    public var background: [Working]?

    public init(files: [CheckpointFile], background: [Working]? = nil) {
        self.files = files
        self.background = background
    }
}

public struct ProjectEntry: Codable, Sendable, Equatable, Hashable {
    public var path: String
    public var kind: String
    public var isFolder: Bool { kind == "folder" }
}

public struct ProjectEntries: Codable, Sendable { public var entries: [ProjectEntry] }

public struct FolderListing: Codable, Sendable, Equatable {
    public struct Entry: Codable, Sendable, Equatable, Identifiable {
        public var name: String
        public var path: String
        public var isProject: Bool
        public var id: String { path }
    }
    public var path: String
    public var name: String
    public var parent: String?
    public var isProject: Bool
    public var entries: [Entry]
}

public struct SyncResult: Codable, Sendable {
    public var seq: Int
    public var conversations: [Conversation]
}

public struct WatchResult: Codable, Sendable {
    public var seq: Int
    public var mode: String
    public var conversation: Conversation
    public var items: [Item]
    public var turns: [Turn]
    public var requests: [Item]?
    public var tasks: [HostTask]?
    public var hasMoreBefore: Bool?
    public var outline: SectionOutline?
    public var sections: [SectionContent]?
}

public struct SectionsResult: Codable, Sendable {
    public var epoch: String
    public var seq: Int
    public var sections: [SectionContent]
}

public struct FindResult: Codable, Sendable { public var starts: [Int] }

public struct PlaceResult: Codable, Sendable {
    public var start: Int?
    public var position: Int
    public var turnId: String?
}

public struct InnerResult: Codable, Sendable { public var items: [Item] }

public struct SubagentsResult: Codable, Sendable {
    public struct Entry: Codable, Sendable {
        public var item: Item
        public var said: Item?
    }
    public var agents: [Entry]
}

public struct PromptsResult: Codable, Sendable {
    public struct Prompt: Codable, Sendable, Equatable {
        public var id: String
        public var turnId: String?
        public var position: Int
        public var text: String
        public var answer: String
    }
    public var prompts: [Prompt]
}

public struct Tagged<Result: Decodable & Sendable>: Decodable, Sendable {
    public var tag: String?
    public var result: Result?

    private enum CodingKeys: String, CodingKey { case tag, unchanged }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        tag = try values.decodeIfPresent(String.self, forKey: .tag)
        result = try values.decodeIfPresent(Bool.self, forKey: .unchanged) == true ? nil : Result(from: decoder)
    }
}

public struct ArchivedPage: Codable, Sendable {
    public var conversations: [Conversation]
}

public struct HistoryResult: Codable, Sendable {
    public var items: [Item]
    public var turns: [Turn]
    public var hasMoreBefore: Bool
}

public struct ItemResult: Codable, Sendable { public var item: Item }

public struct SendResult: Codable, Sendable {
    public var conversationId: String
    public var turnId: String
}

public struct MachineInfo: Codable, Equatable, Sendable {
    public var kind: String
    public var model: String?
    public var system: String?
}

public struct DiffResult: Decodable, Sendable {
    public var patch: String
}

public struct SharedPreferences: Decodable, Sendable {
    public var projectNames: [String: String]
    public var newConversation: NewConversationDefaults
    public var limitsDisplay: LimitsDisplay?
    /// Which harnesses show in the composer's picker on this machine (at most four); nil uses the default.
    public var composerHarnesses: [String]?

    public init(projectNames: [String: String], newConversation: NewConversationDefaults = .init(),
                limitsDisplay: LimitsDisplay? = nil, composerHarnesses: [String]? = nil) {
        self.projectNames = projectNames
        self.newConversation = newConversation
        self.limitsDisplay = limitsDisplay
        self.composerHarnesses = composerHarnesses
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        projectNames = try container.decodeIfPresent([String: String].self, forKey: .projectNames) ?? [:]
        newConversation = NewConversationDefaults(
            agent: try container.decodeIfPresent(String.self, forKey: .defaultAgent),
            agents: (try? container.decodeIfPresent([String: NewConversationDefaults.Agent].self, forKey: .agents)) ?? [:])
        limitsDisplay = try? container.decodeIfPresent(LimitsDisplay.self, forKey: .limitsDisplay)
        composerHarnesses = try? container.decodeIfPresent([String].self, forKey: .composerHarnesses)
    }

    private enum CodingKeys: String, CodingKey { case projectNames, defaultAgent, agents, limitsDisplay, composerHarnesses }
}

public struct NewConversationDefaults: Codable, Sendable, Equatable {
    public struct Agent: Codable, Sendable, Equatable {
        public var model: String?
        public var effort: String?

        public init(model: String? = nil, effort: String? = nil) {
            self.model = model
            self.effort = effort
        }
    }

    public var agent: String?
    public var agents: [String: Agent]

    public init(agent: String? = nil, agents: [String: Agent] = [:]) {
        self.agent = agent
        self.agents = agents
    }

    public func changes(from before: Self) -> [PreferenceChange] {
        var changes: [PreferenceChange] = []
        if agent != before.agent { changes.append(.set(["defaultAgent"], agent)) }
        for id in Set(agents.keys).union(before.agents.keys).sorted() {
            let now = agents[id] ?? .init(), was = before.agents[id] ?? .init()
            if now.model != was.model { changes.append(.set(["agents", id, "model"], now.model)) }
            if now.effort != was.effort { changes.append(.set(["agents", id, "effort"], now.effort)) }
        }
        return changes
    }
}

public struct PreferenceChange: Equatable, Sendable {
    public var path: [String]
    public var value: JSONValue

    public static func set(_ path: [String], _ value: String?) -> Self { .init(path: path, value: value.map { .string($0) } ?? .null) }
    public static func set(_ path: [String], list value: [String]?) -> Self { .init(path: path, value: value.map { .array($0.map { .string($0) }) } ?? .null) }

    public var params: [String: JSONValue] { ["path": .array(path.map { .string($0) }), "value": value] }
}
