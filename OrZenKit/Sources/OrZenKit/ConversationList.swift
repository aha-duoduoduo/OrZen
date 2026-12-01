import Foundation

/// The conversation list in the local cache, in a compact binary form: twenty thousand summaries
/// decode in a few milliseconds, where JSON takes over a hundred. The fields are written and read
/// back by the one list in `Conversation.fields`; strings are a length and UTF-8 bytes, a missing
/// one has the largest length. A file that is cut short or from another version reads as nothing,
/// and the app then syncs the whole list again.
public enum ConversationList {
    /// "OZL" and the version; a change to the fields needs a new version.
    static let magic: UInt32 = 0x4F5A_4C10

    public static func encode(seq: Int, _ conversations: [Conversation]) -> Data {
        var writer = Writer()
        writer.integer(UInt32(magic))
        writer.integer(Int64(seq))
        writer.integer(UInt32(conversations.count))
        for conversation in conversations {
            var copy = conversation
            copy.fields(&writer)
        }
        return Data(writer.bytes)
    }

    public static func decode(_ data: Data) -> (seq: Int, conversations: [Conversation])? {
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> (seq: Int, conversations: [Conversation])? in
            var reader = Reader(raw: raw)
            guard let magic: UInt32 = reader.integer(), magic == Self.magic,
                  let seq: Int64 = reader.integer(), let count: UInt32 = reader.integer() else { return nil }
            var conversations: [Conversation] = []
            // A count read from a damaged file is not believed past what the file could hold.
            conversations.reserveCapacity(min(Int(count), raw.count / 16))
            for _ in 0..<count {
                var conversation = Conversation.blank
                conversation.fields(&reader)
                guard !reader.failed else { return nil }
                conversations.append(conversation)
            }
            return reader.atEnd ? (Int(seq), conversations) : nil
        }
    }

    private struct Writer: ListFields {
        var bytes: [UInt8] = []

        mutating func field(_ value: inout String) { string(value) }
        mutating func field(_ value: inout String?) { string(value) }
        mutating func field(_ value: inout Bool) { integer(UInt8(value ? 1 : 0)) }
        mutating func field(_ value: inout Int) { integer(Int64(value)) }
        mutating func field(_ value: inout Int?) { integer(Int64(value ?? -1)) }
        mutating func field<T: RawRepresentable>(_ value: inout T) where T.RawValue == String { string(value.rawValue) }

        mutating func field(_ value: inout [String: String]) {
            let sorted = value.sorted { $0.key < $1.key }
            integer(UInt32(sorted.count))
            for (key, text) in sorted {
                string(key)
                string(text)
            }
        }

        mutating func integer<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { bytes.append(contentsOf: $0) }
        }

        mutating func string(_ value: String?) {
            guard var text = value else { return integer(UInt32.max) }
            text.withUTF8 { utf8 in
                integer(UInt32(utf8.count))
                bytes.append(contentsOf: utf8)
            }
        }
    }

    private struct Reader: ListFields {
        let raw: UnsafeRawBufferPointer
        var offset = 0
        /// The data ended early or held what no field can be: the whole list reads as nothing.
        var failed = false

        var atEnd: Bool { offset == raw.count }

        mutating func field(_ value: inout String) { if let text = string() { value = text } else { failed = true } }
        mutating func field(_ value: inout String?) { if let text = optionalString() { value = text } else { failed = true } }
        mutating func field(_ value: inout Bool) { if let flag: UInt8 = integer() { value = flag != 0 } else { failed = true } }
        mutating func field(_ value: inout Int) { if let number: Int64 = integer() { value = Int(number) } else { failed = true } }
        mutating func field(_ value: inout Int?) { if let number: Int64 = integer() { value = number < 0 ? nil : Int(number) } else { failed = true } }

        mutating func field<T: RawRepresentable>(_ value: inout T) where T.RawValue == String {
            if let text = string(), let read = T(rawValue: text) { value = read } else { failed = true }
        }

        mutating func field(_ value: inout [String: String]) {
            guard let count: UInt32 = integer() else { return failed = true }
            var read: [String: String] = [:]
            for _ in 0..<count {
                guard let key = string(), let text = string() else { return failed = true }
                read[key] = text
            }
            value = read
        }

        mutating func integer<T: FixedWidthInteger>() -> T? {
            let size = MemoryLayout<T>.size
            guard offset + size <= raw.count else { return nil }
            defer { offset += size }
            return T(littleEndian: raw.loadUnaligned(fromByteOffset: offset, as: T.self))
        }

        /// `nil` when the data ends early; `.some(nil)` for a string that was missing.
        mutating func optionalString() -> String?? {
            guard let length: UInt32 = integer() else { return nil }
            if length == .max { return .some(nil) }
            let end = offset + Int(length)
            guard end <= raw.count else { return nil }
            defer { offset = end }
            return String(decoding: UnsafeRawBufferPointer(rebasing: raw[offset..<end]), as: UTF8.self)
        }

        mutating func string() -> String? { optionalString() ?? nil }
    }
}

/// Writes a summary's fields to the cache or reads them back, one at a time, in the order
/// `Conversation.fields` takes them.
protocol ListFields {
    mutating func field(_ value: inout String)
    mutating func field(_ value: inout String?)
    mutating func field(_ value: inout Bool)
    mutating func field(_ value: inout Int)
    /// A number that may be missing, written as -1: none of them is below 0.
    mutating func field(_ value: inout Int?)
    mutating func field<T: RawRepresentable>(_ value: inout T) where T.RawValue == String
    mutating func field(_ value: inout [String: String])
}

extension Conversation {
    /// What a summary is read into.
    static let blank = Conversation(id: "", parentId: nil, title: "", kind: "", cwd: "", agent: "", model: nil, effort: nil, permissionMode: nil, status: .idle,
                                    queueHeld: false, pinnedAt: nil, archivedAt: nil, readAt: nil, deletedAt: nil, context: nil, createdAt: "", activityAt: "", seq: 0)

    /// Every field in the cache, in the file's order: the one list both writing and reading go
    /// through, so a field the list should keep is added here once. A nested record is taken
    /// apart into its fields and put back together.
    mutating func fields<F: ListFields>(_ f: inout F) {
        f.field(&id)
        f.field(&parentId)
        f.field(&title)
        f.field(&titleSource)
        f.field(&kind)
        f.field(&cwd)
        f.field(&project)
        f.field(&agent)
        f.field(&model)
        f.field(&effort)
        f.field(&fast)
        f.field(&permissionMode)
        f.field(&compactAt)
        f.field(&status)
        f.field(&lastTurnStatus)
        f.field(&continues)
        f.field(&lastTurnQuiet)
        f.field(&lastTurnAlert)
        f.field(&notifications)
        f.field(&preview)
        f.field(&queueHeld)
        f.field(&pinnedAt)
        f.field(&archivedAt)
        f.field(&readAt)
        f.field(&deletedAt)
        var forked = (forkedFrom?.conversationId, forkedFrom?.turnId)
        f.field(&forked.0)
        f.field(&forked.1)
        forkedFrom = forked.0.flatMap { id in forked.1.map { ForkOrigin(conversationId: id, turnId: $0) } }
        var from = (origin?.kind, origin?.name, origin?.role)
        f.field(&from.0)
        f.field(&from.1)
        f.field(&from.2)
        origin = from.0.map { Origin(kind: $0, name: from.1, role: from.2) }
        var tokens = (context?.usedTokens, context?.maxTokens)
        f.field(&tokens.0)
        f.field(&tokens.1)
        context = tokens.0.map { ContextUsage(usedTokens: $0, maxTokens: tokens.1 ?? 0) }
        var status = agentStatus ?? [:]
        f.field(&status)
        agentStatus = status.isEmpty ? nil : status
        var relay = (ext?.relay?.role, ext?.relay?.duty, ext?.relay?.coordinator == true)
        f.field(&relay.0)
        f.field(&relay.1)
        f.field(&relay.2)
        ext = relay.0 == nil && relay.1 == nil && !relay.2 ? nil
            : ConversationExt(relay: RelayStanding(role: relay.0, duty: relay.1, coordinator: relay.2 ? true : nil))
        f.field(&createdAt)
        f.field(&activityAt)
        f.field(&seq)
    }

    /// A summary with what it holds named, as the tests make them.
    init(id: String, parentId: String?, title: String, titleSource: String? = nil, kind: String, cwd: String, project: String? = nil, agent: String, model: String?,
         effort: String?, fast: Bool = false, permissionMode: String?, compactAt: Int? = nil, status: ConversationStatus, lastTurnStatus: String? = nil, continues: String? = nil,
         lastTurnQuiet: Bool = false, lastTurnAlert: String? = nil, notifications: String? = nil, preview: String = "", queueHeld: Bool, pinnedAt: String?, archivedAt: String?,
         readAt: String?, deletedAt: String?, forkedFrom: ForkOrigin? = nil, origin: Origin? = nil, context: ContextUsage?,
         agentStatus: [String: String]? = nil, ext: ConversationExt? = nil, createdAt: String, activityAt: String, seq: Int) {
        self.id = id
        self.parentId = parentId
        self.title = title
        self.titleSource = titleSource
        self.kind = kind
        self.cwd = cwd
        self.project = project
        self.agent = agent
        self.model = model
        self.effort = effort
        self.fast = fast
        self.permissionMode = permissionMode
        self.compactAt = compactAt
        self.status = status
        self.lastTurnStatus = lastTurnStatus
        self.continues = continues
        self.lastTurnQuiet = lastTurnQuiet
        self.lastTurnAlert = lastTurnAlert
        self.notifications = notifications
        self.preview = preview
        self.queueHeld = queueHeld
        self.pinnedAt = pinnedAt
        self.archivedAt = archivedAt
        self.readAt = readAt
        self.deletedAt = deletedAt
        self.forkedFrom = forkedFrom
        self.origin = origin
        self.context = context
        self.agentStatus = agentStatus
        self.ext = ext
        self.createdAt = createdAt
        self.activityAt = activityAt
        self.seq = seq
    }
}
