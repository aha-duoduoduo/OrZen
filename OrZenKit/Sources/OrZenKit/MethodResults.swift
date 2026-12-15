import Foundation

// What the Host's methods answer, beside the records themselves.

public struct HostIdentity: Codable, Sendable, Equatable, Hashable {
    public var id: String
    public var name: String
    public var version: String
    public var `protocol`: Int
    /// What kind of machine it is, as Node names it.
    public var platform: String?
}

public struct HelloResult: Codable, Sendable {
    public var host: HostIdentity
    public var seq: Int
    public var methods: [String]
    /// The Host runs under its launcher with a source to update from (`host.update`).
    public var updates: Bool?
    /// How its last update ended.
    public var update: UpdateOutcome?
    /// The commit its own update source is at: the version an update brings, to compare with
    /// the version each Host runs. Absent where the Host fetches its versions from another.
    public var latest: SourceCommit?
    /// The device the token is for, when this one connects as one of the owner's devices.
    public var device: String?
}

/// A commit a Host's source is at, as its version names it: “ece6d214”, “+” after it when the
/// folder had changes.
public struct SourceCommit: Codable, Sendable, Equatable {
    public var commit: String
    public var date: String
    /// The source is a checkout of the repository, not the copy an OrZen carries.
    public var checkout: Bool?
}

/// `host.latest`: the commit the Host's source is at now.
public struct LatestResult: Codable, Sendable {
    public var latest: SourceCommit?
}

/// How an update of a Host ended, as its launcher recorded it.
public struct UpdateOutcome: Codable, Sendable, Equatable {
    public var id: String
    public var from: String
    public var to: String
    /// `committed`, `rolled-back` or `refused`.
    public var result: String
    public var reason: String?
    /// Taken on by the running Host without a restart: only extensions changed.
    public var hot: Bool?

    /// It ended on the commit it began with: versions are named “<date>-<time>-<commit>”.
    public var broughtNothing: Bool {
        result == "committed" && from.split(separator: "-").last == to.split(separator: "-").last
    }
}

/// Where an update the Host is making stands (`host.updateStatus`).
public struct UpdateStatus: Codable, Sendable, Equatable {
    /// `idle`, `staging`, `switching`, `done` (ended without a restart, as `outcome` says) or `failed`.
    public var status: String
    public var id: String?
    public var step: String?
    public var error: String?
    public var outcome: UpdateOutcome?
}

/// A picture in a project folder that may be its own mark (`files.icon`), best first.
public struct IconCandidate: Codable, Sendable, Equatable {
    public var path: String
    public var mimeType: String
    public var size: Int
    public var modifiedAt: String
}

public struct IconCandidates: Codable, Sendable {
    public var candidates: [IconCandidate]
}

/// A file read from the conversation's folder, in chunks (`files.read`).
public struct FileChunk: Codable, Sendable {
    public var name: String?
    public var mimeType: String?
    public var size: Int?
    public var data: String
    public var nextOffset: Int?
}

/// A conversation another one handed work to (`delegate.tree`): a subagent or a team member.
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

/// A file a restore puts back (`checkpoints.restore`).
public struct CheckpointFile: Codable, Sendable, Equatable, Hashable {
    public var path: String
    public var status: String?
}

public struct RestoreResult: Codable, Sendable {
    public var files: [CheckpointFile]
}

/// A project's file or folder matching what follows “@” in the composer (`files.search`).
public struct ProjectEntry: Codable, Sendable, Equatable, Hashable {
    /// Relative to the project, “/” between folders.
    public var path: String
    public var kind: String
    public var isFolder: Bool { kind == "folder" }
}

public struct ProjectEntries: Codable, Sendable { public var entries: [ProjectEntry] }

/// A folder on a machine and the folders in it (`files.folders`), to choose where a conversation
/// there works. `parent` is nil at the top of what can be reached.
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
    /// What changed of the sections since the outline the app has; none from a Host that does not cut
    /// conversations, or has yet to cut this one.
    public var outline: SectionOutline?
    /// In a window, the sections it opens with, in place of `items`.
    public var sections: [SectionContent]?
}

/// Sections asked for, as of `seq` (`conversation.sections`).
public struct SectionsResult: Codable, Sendable {
    public var epoch: String
    public var seq: Int
    public var sections: [SectionContent]
}

/// Where the sections that may hold some words start (`conversation.find`), or show pictures
/// and the like (`conversation.media`).
public struct FindResult: Codable, Sendable { public var starts: [Int] }

/// The section an item or a turn is in (`conversation.place`).
public struct PlaceResult: Codable, Sendable {
    public var start: Int?
    public var position: Int
    public var turnId: String?
}

/// The steps inside an item (`conversation.inner`).
public struct InnerResult: Codable, Sendable { public var items: [Item] }

/// The subagents an agent started itself, each with what it said last (`conversation.subagents`).
public struct SubagentsResult: Codable, Sendable {
    public struct Entry: Codable, Sendable {
        public var item: Item
        public var said: Item?
    }
    public var agents: [Entry]
}

/// Messages sent, newest first; with only those the user typed, each with the start of its answer
/// (`conversation.prompts`).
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

/// An answer asked for with `known`, the tag given with the one held (or an empty one): `result` is nil
/// while the Host has nothing else to tell. A Host older than this gives all of it and no tag.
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
    /// The turns of these items.
    public var turns: [Turn]
    public var hasMoreBefore: Bool
}

public struct ItemResult: Codable, Sendable { public var item: Item }

public struct SendResult: Codable, Sendable {
    public var conversationId: String
    public var turnId: String
}

/// What machine a Host runs on (`machine.info`): its kind (`macbook`, `mac-mini`, `mac-studio`,
/// `imac`, `mac-pro`, `mac`, `synology`, `server`), its model and its system, as it names them.
public struct MachineInfo: Codable, Equatable, Sendable {
    public var kind: String
    public var model: String?
    public var system: String?
}

/// What a turn changed in one file, as a patch (`checkpoints.diff`).
public struct DiffResult: Decodable, Sendable {
    public var patch: String
}

/// The settings the apps share through the Host's preferences extension (`preferences.get`), as
/// far as these apps read them; the Host keeps them as written and reads none.
public struct SharedPreferences: Decodable, Sendable {
    /// Names given to project folders, by path.
    public var projectNames: [String: String]
    /// What a new conversation on this machine starts with.
    public var newConversation: NewConversationDefaults
    /// Which agents' usage rings show, and in what order, as last set anywhere.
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

/// The agent a new conversation on a machine starts with, and each agent's model and reasoning
/// effort, set in the settings and kept by the machine's Host for every device
/// (`defaultAgent`, `agents.<id>.model`, `agents.<id>.effort`). None set, the agent's own.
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

    /// What changed from `before`, one setting at a time as the Host keeps them; one set back to the
    /// agent's own is taken away.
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

/// One change of the settings the apps share (`preferences.change`), made against what the Host
/// keeps at that moment: a setting where `path` leads, set or taken away.
public struct PreferenceChange: Equatable, Sendable {
    public var path: [String]
    public var value: JSONValue

    public static func set(_ path: [String], _ value: String?) -> Self { .init(path: path, value: value.map { .string($0) } ?? .null) }
    public static func set(_ path: [String], list value: [String]?) -> Self { .init(path: path, value: value.map { .array($0.map { .string($0) }) } ?? .null) }

    public var params: [String: JSONValue] { ["path": .array(path.map { .string($0) }), "value": value] }
}
