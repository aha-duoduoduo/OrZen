import Foundation

public enum Attention: Equatable, Sendable {
    case waiting
    /// A turn ended, done or failed. One you stopped yourself tells nothing.
    case ended(failed: Bool)

    /// What `new`, changed from `old`, asks of you. A subagent's own conversation asks nothing:
    /// what it needs from you is passed up to the conversation that started it. Nor does a turn the
    /// conversation goes on from by itself, as when the agent waits for work in the background, nor
    /// one another conversation started (`lastTurnQuiet`) unless its agent asked for you. A failed
    /// turn the Host still called quiet is a member's that answers its sender alone, whose failure
    /// goes back to that sender. A conversation set to `needs_you` tells only what needs you, one
    /// set `off` nothing.
    public static func of(old: Conversation, new: Conversation) -> Attention? {
        guard new.parentId == nil, old.status != new.status, new.notifications != "off" else { return nil }
        if new.status == .waiting { return .waiting }
        guard new.status == .idle else { return nil }
        if old.status == .waiting, old.activityAt == new.activityAt { return nil }
        switch new.lastTurnStatus {
        case "completed":
            guard new.continues == nil || new.continues == "reply", !new.lastTurnQuiet else { return nil }
            return new.notifications == "needs_you" && new.lastTurnAlert == nil ? nil : .ended(failed: false)
        case "failed": return new.lastTurnQuiet ? nil : .ended(failed: true)
        default: return nil
        }
    }

    public var kind: String {
        switch self {
        case .waiting: "request.opened"
        case .ended: "turn.ended"
        }
    }

    /// Whether the details a notice tells, the request waiting or why the turn failed, have to be
    /// read from the conversation: the list of conversations does not hold them.
    public var needsDetails: Bool { self != .ended(failed: false) }

    /// What the notification says, or nil when this is not worth one after all: a turn the Host's
    /// restart cut, which goes on by itself. `request` is the request waiting and `failure` why the
    /// turn failed, when they could be read; `resumes`, whether the Host will send it on by itself.
    public func notice(conversation: Conversation, request: Item?, failure: Failure?, resumes: Bool) -> AttentionNotice? {
        let title = conversation.title.isEmpty ? String(localized: "新对话", bundle: .module) : conversation.title
        switch self {
        case .waiting:
            guard let request else { return AttentionNotice(title: title, body: String(localized: "等你处理", bundle: .module)) }
            return AttentionNotice(title: title, body: Self.waiting(request))
        case .ended(failed: false):
            let told = if let alert = conversation.lastTurnAlert, !alert.isEmpty { Self.plain(alert) } else {
                Self.plain(conversation.preview, cut: conversation.preview.utf16.count >= Self.previewLength)
            }
            return AttentionNotice(title: title, body: told.isEmpty ? String(localized: "已完成", bundle: .module) : told)
        case .ended(failed: true):
            guard let failure else { return AttentionNotice(title: title, body: String(localized: "没有完成", bundle: .module)) }
            switch failure.class {
            case "host_restart": return nil
            case "usage_limit":
                return AttentionNotice(title: title, body: resumes
                    ? String(localized: "额度已用完，恢复后会自动继续", bundle: .module)
                    : String(localized: "额度已用完", bundle: .module))
            default:
                if failure.message.isEmpty { return AttentionNotice(title: title, body: String(localized: "运行失败，原因不明", bundle: .module)) }
                return AttentionNotice(title: title, body: String(localized: "运行失败\n\(failure.message)", bundle: .module))
            }
        }
    }

    /// What waits, a sentence for each kind, and on its own line what about: the question asked, or
    /// the tool asking leave. Kept apart rather than joined with a colon, as what a request is about
    /// often has one of its own. A request passed up from a subagent names the subagent. The push
    /// service says the same.
    static func waiting(_ request: Item) -> String {
        let data = request.data
        let kind = data["request"]?.string
        let from = data["forwardedFrom"]?["title"]?.string ?? ""
        let asked = if from.isEmpty {
            kind == "question" ? String(localized: "等待你的回答", bundle: .module)
                : kind == "plan" ? String(localized: "计划等待确认", bundle: .module)
                : String(localized: "需要你的确认", bundle: .module)
        } else {
            kind == "question" ? String(localized: "子代理“\(from)”在等你的回答", bundle: .module)
                : kind == "plan" ? String(localized: "子代理“\(from)”的计划等待确认", bundle: .module)
                : String(localized: "子代理“\(from)”需要你的确认", bundle: .module)
        }
        let summary = switch kind {
        case "question": AttentionText.plain(data["questions"]?.array?.first?["question"]?.string ?? "")
        case "plan": ""
        default: data["title"]?.string ?? data["tool"]?.string ?? ""
        }
        return summary.isEmpty ? asked : "\(asked)\n\(summary)"
    }

    private static func plain(_ markdown: String, cut: Bool = false) -> String {
        AttentionText.plain(markdown, cut: cut).split(separator: "\n").prefix(3).joined(separator: " ")
    }

    private static let previewLength = 200
}

public struct AttentionNotice: Equatable, Sendable {
    public var title: String
    public var body: String
}

public struct NotificationRoute: Equatable, Sendable {
    public static let requestKind = "request.opened"

    public var hostId: String
    public var conversationId: String
    public var kind: String
    public var requestId: String?

    public init(hostId: String, conversationId: String, kind: String, requestId: String? = nil) {
        self.hostId = hostId
        self.conversationId = conversationId
        self.kind = kind
        self.requestId = requestId
    }

    public init?(userInfo: [AnyHashable: Any]) {
        guard let hostId = userInfo["hostId"] as? String, let conversationId = userInfo["conversationId"] as? String else { return nil }
        self.init(hostId: hostId, conversationId: conversationId, kind: userInfo["kind"] as? String ?? "", requestId: userInfo["requestId"] as? String)
    }

    public init?(machine userInfo: [AnyHashable: Any]) {
        guard let hostId = userInfo["hostId"] as? String, let requestId = userInfo["requestId"] as? String else { return nil }
        self.init(hostId: hostId, conversationId: "", kind: userInfo["kind"] as? String ?? "", requestId: requestId)
    }

    public var userInfo: [String: String] {
        var info = ["hostId": hostId, "conversationId": conversationId, "kind": kind]
        if let requestId { info["requestId"] = requestId }
        return info
    }

    public var identifier: String { kind == Self.requestKind ? "\(hostId):\(conversationId):request" : "\(hostId):\(conversationId)" }

    public var identifiers: [String] { ["\(hostId):\(conversationId)", "\(hostId):\(conversationId):request"] }
}
