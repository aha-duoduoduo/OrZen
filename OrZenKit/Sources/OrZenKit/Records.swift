import Foundation

public enum ConversationStatus: String, Codable, Sendable { case idle, running, waiting }

public struct ContextUsage: Codable, Sendable, Equatable, Hashable {
    public var usedTokens: Int
    public var maxTokens: Int
}

public struct ForkOrigin: Codable, Sendable, Equatable, Hashable {
    public var conversationId: String
    public var turnId: String
}

public struct Origin: Codable, Sendable, Equatable, Hashable {
    public var kind: String
    public var name: String?
    public var role: String?
}

public struct RelayStanding: Codable, Sendable, Equatable, Hashable {
    public var role: String?
    public var duty: String?
    public var coordinator: Bool?

    public init(role: String?, duty: String? = nil, coordinator: Bool?) {
        self.role = role
        self.duty = duty
        self.coordinator = coordinator
    }
}

public struct ConversationExt: Codable, Sendable, Equatable, Hashable {
    public var relay: RelayStanding?
}

public struct Conversation: Codable, Sendable, Equatable, Identifiable, Hashable {
    public var id: String
    public var parentId: String?
    public var title: String
    public var titleSource: String?
    public var kind: String
    public var cwd: String
    public var project: String?
    public var agent: String
    public var model: String?
    public var effort: String?
    public var fast: Bool
    public var permissionMode: String?
    public var compactAt: Int?
    public var status: ConversationStatus
    /// How its last turn ended: completed, interrupted or failed.
    public var lastTurnStatus: String?
    public var continues: String?
    public var lastTurnQuiet: Bool
    public var lastTurnAlert: String?
    public var notifications: String?
    public var preview: String
    public var queueHeld: Bool
    public var pinnedAt: String?
    public var archivedAt: String?
    public var readAt: String?
    public var deletedAt: String?
    public var forkedFrom: ForkOrigin?
    public var origin: Origin?
    public var context: ContextUsage?
    public var agentStatus: [String: String]?
    public var ext: ConversationExt?
    public var createdAt: String
    public var activityAt: String
    public var seq: Int

    public var role: String? { ext?.relay?.role.flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 } }
    public var isCoordinator: Bool { role != nil && ext?.relay?.coordinator == true }
    public var duty: String? { role == nil ? nil : ext?.relay?.duty.flatMap { $0.isEmpty ? nil : $0 } }

    public var isProject: Bool { kind == "project" }
    public var projectPath: String { project ?? cwd }
    public var isAside: Bool { origin?.name == "aside" }
    /// Activity after the last read on any device.
    public var isUnread: Bool { readAt.map { $0 < activityAt } ?? true }

    enum CodingKeys: String, CodingKey {
        case id, parentId, title, titleSource, kind, cwd, project, agent, model, effort, fast, permissionMode, compactAt, status, lastTurnStatus, continues,
             lastTurnQuiet, lastTurnAlert, notifications, preview, queueHeld,
             pinnedAt, archivedAt, readAt, deletedAt, forkedFrom, origin, context, agentStatus, ext, createdAt, activityAt, seq
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        parentId = try c.decodeIfPresent(String.self, forKey: .parentId)
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        titleSource = try c.decodeIfPresent(String.self, forKey: .titleSource)
        kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "project"
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd) ?? ""
        project = try c.decodeIfPresent(String.self, forKey: .project)
        agent = try c.decodeIfPresent(String.self, forKey: .agent) ?? ""
        model = try c.decodeIfPresent(String.self, forKey: .model)
        effort = try c.decodeIfPresent(String.self, forKey: .effort)
        fast = try c.decodeIfPresent(Bool.self, forKey: .fast) ?? false
        permissionMode = try c.decodeIfPresent(String.self, forKey: .permissionMode)
        compactAt = try c.decodeIfPresent(Int.self, forKey: .compactAt)
        status = (try? c.decodeIfPresent(ConversationStatus.self, forKey: .status)) ?? .idle
        lastTurnStatus = try c.decodeIfPresent(String.self, forKey: .lastTurnStatus)
        continues = try c.decodeIfPresent(String.self, forKey: .continues)
        lastTurnQuiet = try c.decodeIfPresent(Bool.self, forKey: .lastTurnQuiet) ?? false
        lastTurnAlert = try c.decodeIfPresent(String.self, forKey: .lastTurnAlert)
        notifications = try c.decodeIfPresent(String.self, forKey: .notifications)
        preview = try c.decodeIfPresent(String.self, forKey: .preview) ?? ""
        queueHeld = try c.decodeIfPresent(Bool.self, forKey: .queueHeld) ?? false
        pinnedAt = try c.decodeIfPresent(String.self, forKey: .pinnedAt)
        archivedAt = try c.decodeIfPresent(String.self, forKey: .archivedAt)
        readAt = try c.decodeIfPresent(String.self, forKey: .readAt)
        deletedAt = try c.decodeIfPresent(String.self, forKey: .deletedAt)
        forkedFrom = try? c.decodeIfPresent(ForkOrigin.self, forKey: .forkedFrom)
        origin = try? c.decodeIfPresent(Origin.self, forKey: .origin)
        context = try c.decodeIfPresent(ContextUsage.self, forKey: .context)
        agentStatus = try? c.decodeIfPresent([String: String].self, forKey: .agentStatus)
        ext = try? c.decodeIfPresent(ConversationExt.self, forKey: .ext)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        activityAt = try c.decodeIfPresent(String.self, forKey: .activityAt) ?? createdAt
        seq = try c.decodeIfPresent(Int.self, forKey: .seq) ?? 0
    }
}

public struct Failure: Codable, Sendable, Equatable, Hashable {
    public var `class`: String
    public var message: String
}

public struct Turn: Codable, Sendable, Equatable, Identifiable, Hashable {
    public var id: String
    public var conversationId: String
    public var position: Int
    public var status: String
    public var reverted: JSONValue?
    public var agent: String?
    public var model: String?
    public var failure: Failure?
    public var durationMs: Double?
    public var createdAt: String
    public var imported: Bool?
    public var startedAt: String?
    public var completedAt: String?
    public var userItemId: String?
    public var input: JSONValue?
    public var from: JSONValue?
    public var copiedFrom: ForkOrigin?
    public var seq: Int
    public var ext: JSONValue?
    public var alert: String?
    public var alertMedia: JSONValue?
    /// The position of the message the user wrote into the turn after `alert`, which stays before it.
    public var alertBefore: Int?
    /// The conversations the turn answered (`conversationId`, and `machine` for one on another
    /// machine), none when it answered no one; nil on one no other conversation wrote to, that did
    /// not complete, or from before the Host kept it (2026-12-13).
    public var answeredTo: JSONValue?
    public var noAnswer: JSONValue?

    public var isRunning: Bool { status == "running" }
    public var continuation: String? { ext?["automation"]?["reason"]?.string }
    public var isExchange: Bool { ext?["relay"] != nil }
    public var foundNothingNew: Bool { ext?["automation"]?["nothingNew"]?.bool == true }
    public var inputText: String { input?["text"]?.string ?? "" }
    public var inputAttachments: [AttachmentRef] { AttachmentRef.list(input?["attachments"]) }
    public var isQueued: Bool { status == "queued" }

    /// The messages waiting for another turn, in order: while one runs, while the queue holds
    /// after a stop or a failure, or sent before the one ahead of them ended. One sent to the
    /// conversation at rest is queued only for the moment before it starts: it is the message on
    /// its way, shown so, not one waiting.
    public static func waiting(_ turns: some Collection<Turn>, held: Bool) -> [Turn] {
        let queued = turns.filter { $0.isQueued && $0.userItemId == nil }.sorted { $0.position < $1.position }
        guard !queued.isEmpty, !held, !turns.contains(where: \.isRunning) else { return queued }
        let ended = turns.filter { !$0.isQueued }.compactMap(\.completedAt).max() ?? ""
        return queued.filter { $0.createdAt < ended }
    }
    public var isReverted: Bool { reverted != nil && reverted != .null }

    public init(id: String, conversationId: String, position: Int, status: String, agent: String? = nil,
                model: String? = nil, durationMs: Double? = nil, createdAt: String, startedAt: String? = nil, completedAt: String? = nil,
                userItemId: String? = nil, seq: Int = 0) {
        self.id = id; self.conversationId = conversationId; self.position = position; self.status = status
        self.agent = agent; self.model = model; self.durationMs = durationMs
        self.createdAt = createdAt; self.startedAt = startedAt; self.completedAt = completedAt; self.userItemId = userItemId
        self.seq = seq
    }

    enum CodingKeys: String, CodingKey {
        case id, conversationId, position, status, reverted, agent, model, failure, durationMs, createdAt,
             imported, startedAt, completedAt, userItemId, input, from, copiedFrom, seq, ext, alert, alertMedia, alertBefore, answeredTo, noAnswer
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId) ?? ""
        position = try c.decodeIfPresent(Int.self, forKey: .position) ?? 0
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "completed"
        reverted = try c.decodeIfPresent(JSONValue.self, forKey: .reverted)
        agent = try c.decodeIfPresent(String.self, forKey: .agent)
        model = try c.decodeIfPresent(String.self, forKey: .model)
        failure = try c.decodeIfPresent(Failure.self, forKey: .failure)
        durationMs = try c.decodeIfPresent(Double.self, forKey: .durationMs)
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        imported = try c.decodeIfPresent(Bool.self, forKey: .imported)
        startedAt = try c.decodeIfPresent(String.self, forKey: .startedAt)
        input = try c.decodeIfPresent(JSONValue.self, forKey: .input)
        from = try? c.decodeIfPresent(JSONValue.self, forKey: .from)
        completedAt = try c.decodeIfPresent(String.self, forKey: .completedAt)
        userItemId = try c.decodeIfPresent(String.self, forKey: .userItemId)
        copiedFrom = try? c.decodeIfPresent(ForkOrigin.self, forKey: .copiedFrom)
        seq = try c.decodeIfPresent(Int.self, forKey: .seq) ?? 0
        let ext = try? c.decodeIfPresent(JSONValue.self, forKey: .ext)
        var kept: [String: JSONValue] = [:]
        if let automation = ext?["automation"] { kept["automation"] = automation }
        if let relay = ext?["relay"]?["kind"] { kept["relay"] = ["kind": relay] }
        self.ext = kept.isEmpty ? nil : .object(kept)
        alert = try c.decodeIfPresent(String.self, forKey: .alert)
        alertMedia = try? c.decodeIfPresent(JSONValue.self, forKey: .alertMedia)
        alertBefore = try? c.decodeIfPresent(Int.self, forKey: .alertBefore)
        answeredTo = try? c.decodeIfPresent(JSONValue.self, forKey: .answeredTo)
        noAnswer = try? c.decodeIfPresent(JSONValue.self, forKey: .noAnswer)
    }
}

public struct Item: Codable, Sendable, Equatable, Identifiable, Hashable {
    public var id: String
    public var conversationId: String
    public var turnId: String?
    public var parentId: String?
    public var position: Int
    public var kind: String
    public var status: String
    public var data: JSONValue
    public var createdAt: String
    public var completedAt: String?
    public var deleted: Bool
    public var truncated: [String]?
    public var seq: Int
    public var inner: Bool?
    public var of: String?

    public var text: String { data["text"]?.string ?? "" }

    enum CodingKeys: String, CodingKey {
        case id, conversationId, turnId, parentId, position, kind, status, data, createdAt, completedAt, deleted,
             truncated, seq, inner, of
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        conversationId = try c.decodeIfPresent(String.self, forKey: .conversationId) ?? ""
        turnId = try c.decodeIfPresent(String.self, forKey: .turnId)
        parentId = try c.decodeIfPresent(String.self, forKey: .parentId)
        position = try c.decodeIfPresent(Int.self, forKey: .position) ?? 0
        kind = try c.decode(String.self, forKey: .kind)
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "completed"
        data = try c.decodeIfPresent(JSONValue.self, forKey: .data) ?? .object([:])
        createdAt = try c.decodeIfPresent(String.self, forKey: .createdAt) ?? ""
        completedAt = try c.decodeIfPresent(String.self, forKey: .completedAt)
        deleted = try c.decodeIfPresent(Bool.self, forKey: .deleted) ?? false
        truncated = try c.decodeIfPresent([String].self, forKey: .truncated)
        seq = try c.decodeIfPresent(Int.self, forKey: .seq) ?? 0
        inner = try c.decodeIfPresent(Bool.self, forKey: .inner)
        of = try c.decodeIfPresent(String.self, forKey: .of)
    }

    public init(id: String, conversationId: String, turnId: String?, parentId: String? = nil, position: Int,
                kind: String, status: String, data: JSONValue, createdAt: String = "", seq: Int = 0) {
        self.id = id; self.conversationId = conversationId; self.turnId = turnId; self.parentId = parentId
        self.position = position; self.kind = kind; self.status = status; self.data = data
        self.createdAt = createdAt; self.completedAt = nil; self.deleted = false; self.truncated = nil; self.seq = seq
    }
}

public struct HostTask: Codable, Sendable, Equatable, Identifiable, Hashable {
    public var id: String
    public var kind: String
    public var conversationId: String?
    public var status: String
    public var dueAt: Double?
    public var label: String?
    public var seq: Int?
}

public struct AttachmentRef: Codable, Sendable, Equatable, Hashable {
    public var id: String
    public var name: String
    public var mimeType: String
    public var size: Int

    public init(id: String, name: String, mimeType: String, size: Int) {
        self.id = id; self.name = name; self.mimeType = mimeType; self.size = size
    }

    public var isImage: Bool { mimeType.hasPrefix("image/") }

    public static func list(_ value: JSONValue?) -> [AttachmentRef] {
        (value?.array ?? []).compactMap { value in
            guard let id = value["id"]?.string else { return nil }
            return AttachmentRef(id: id, name: value["name"]?.string ?? String(localized: "文件", bundle: .module),
                                 mimeType: value["mimeType"]?.string ?? "", size: value["size"]?.int ?? 0)
        }
    }
}

public struct ChangeSet: Codable, Sendable {
    public var seq: Int
    public var conversations: [Conversation]
    public var turns: [Turn]
    public var items: [Item]
    public var tasks: [HostTask]?
}

public struct Delta: Codable, Sendable, Equatable {
    public var conversationId: String
    public var itemId: String
    public var offset: Int
    public var text: String
}

public struct HostErrorBody: Codable, Sendable, Error, Equatable {
    public var code: String
    public var message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }
}

extension HostErrorBody: LocalizedError {
    public var errorDescription: String? { message }
}
