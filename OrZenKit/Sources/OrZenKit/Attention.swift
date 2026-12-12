import Foundation

/// What a change of a conversation is worth telling you while you are not looking at OrZen: a
/// request waiting for your answer, or a turn that ended. The same rules on every device.
public enum Attention: Equatable, Sendable {
    /// A permission, a question or a plan waits for you.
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
        // Back to idle from a request with no turn ended since (one end moves `activityAt`): asked by
        // work left in the background, or still open as the turn ended. The last answer is not news.
        if old.status == .waiting, old.activityAt == new.activityAt { return nil }
        switch new.lastTurnStatus {
        case "completed":
            // Waiting for another conversation's answer, the turn has said what it has for you; the
            // turn that answer starts is quiet. Other work it goes on with is told when it ends.
            guard new.continues == nil || new.continues == "reply", !new.lastTurnQuiet else { return nil }
            return new.notifications == "needs_you" && new.lastTurnAlert == nil ? nil : .ended(failed: false)
        case "failed": return new.lastTurnQuiet ? nil : .ended(failed: true)
        default: return nil
        }
    }

    /// The event this is, in the push service's words, which a notification's route carries.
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
            // What the agent wrote for you is the whole of it: the turn's answer went to another
            // conversation.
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

    /// The first lines of what an agent wrote without its markdown marks, for a notification's few
    /// lines.
    private static func plain(_ markdown: String, cut: Bool = false) -> String {
        AttentionText.plain(markdown, cut: cut).split(separator: "\n").prefix(3).joined(separator: " ")
    }

    /// The Host keeps this much of an answer (`previewOf`): one as long was cut there.
    private static let previewLength = 200
}

/// A notification's title and body. Where it came from (the machine, the project) is the
/// platform's to add.
public struct AttentionNotice: Equatable, Sendable {
    public var title: String
    public var body: String
}

/// Where a notification leads: the Host, by its own ID, the conversation, what happened, and the
/// request waiting. Notifications this app posts and those the push service sends carry the same
/// keys, so opening either goes the same way.
public struct NotificationRoute: Equatable, Sendable {
    /// The kind of a request's, which goes once the request is settled.
    public static let requestKind = "request.opened"

    public var hostId: String
    public var conversationId: String
    /// `request.opened` or `turn.ended`.
    public var kind: String
    public var requestId: String?

    public init(hostId: String, conversationId: String, kind: String, requestId: String? = nil) {
        self.hostId = hostId
        self.conversationId = conversationId
        self.kind = kind
        self.requestId = requestId
    }

    /// Read from a notification's user info; nil for one that is not OrZen's.
    public init?(userInfo: [AnyHashable: Any]) {
        guard let hostId = userInfo["hostId"] as? String, let conversationId = userInfo["conversationId"] as? String else { return nil }
        self.init(hostId: hostId, conversationId: conversationId, kind: userInfo["kind"] as? String ?? "", requestId: userInfo["requestId"] as? String)
    }

    /// A machine's own request, in no conversation (a system dialog no conversation asked): its
    /// notification's buttons answer it; there is no conversation to open.
    public init?(machine userInfo: [AnyHashable: Any]) {
        guard let hostId = userInfo["hostId"] as? String, let requestId = userInfo["requestId"] as? String else { return nil }
        self.init(hostId: hostId, conversationId: "", kind: userInfo["kind"] as? String ?? "", requestId: requestId)
    }

    public var userInfo: [String: String] {
        var info = ["hostId": hostId, "conversationId": conversationId, "kind": kind]
        if let requestId { info["requestId"] = requestId }
        return info
    }

    /// The name the Mac posts it by. A request's has its own: taken back as the turn ends, it would
    /// take the notice of the end with it.
    public var identifier: String { kind == Self.requestKind ? "\(hostId):\(conversationId):request" : "\(hostId):\(conversationId)" }

    /// Both names of a conversation's: it shows one at a time, the newest.
    public var identifiers: [String] { ["\(hostId):\(conversationId)", "\(hostId):\(conversationId):request"] }
}
