import OrZenKit
import UserNotifications

/// An agent's permission request answered from its notification, without opening the app (asked
/// for by the user on 2026-11-17 for the phone, on 2026-11-30 for the Mac too): the request card's
/// buttons, allow, allow for the conversation when the agent offers that, deny in red, and letting
/// the conversation do anything from now on, which allows this one too. A notification names its
/// set by its category: the push service's and the Mac's own (`category(of:)`) by the same rule. A request
/// answered elsewhere or withdrawn meanwhile is refused by the Host, and nothing changes: a
/// notification says so (`lapsed`), as the one tapped goes either way.
enum NotificationButton: String {
    case allow = "ORZEN_ALLOW"
    case allowForSession = "ORZEN_ALLOW_SESSION"
    case deny = "ORZEN_DENY"
    case open = "ORZEN_OPEN"

    var answer: JSONValue {
        ["decision": .string(self == .allowForSession ? "allowForSession" : self == .deny ? "deny" : "allow")]
    }

    /// No unlocking asked: the buttons work on the lock screen, as the user wants.
    @MainActor static func register(on center: UNUserNotificationCenter) {
        func button(_ action: Self, _ title: String, _ symbol: String, destructive: Bool = false) -> UNNotificationAction {
            UNNotificationAction(identifier: action.rawValue, title: title, options: destructive ? [.destructive] : [],
                                 icon: UNNotificationActionIcon(systemImageName: symbol))
        }
        let allow = button(.allow, String(localized: "允许"), ChoiceSymbols.allow)
        let session = button(.allowForSession, String(localized: "本对话都允许"), ChoiceSymbols.allowAll)
        let deny = button(.deny, String(localized: "拒绝"), ChoiceSymbols.deny, destructive: true)
        let open = button(.open, String(localized: "完全放开"), ChoiceSymbols.open)
        // Every set a category can name: `_SESSION` adds allowing for the conversation,
        // `_FORWARDED` (passed up from a subagent) leaves out letting the conversation do anything,
        // as it would open the conversation it shows in, not the one that asked. Listed one by one,
        // a set added on one side only came without its buttons.
        let categories = [false, true].flatMap { forSession in
            [false, true].map { forwarded in
                UNNotificationCategory(
                    identifier: "ORZEN_PERMISSION\(forSession ? "_SESSION" : "")\(forwarded ? "_FORWARDED" : "")",
                    actions: [allow] + (forSession ? [session] : []) + [deny] + (forwarded ? [] : [open]),
                    intentIdentifiers: [])
            }
        }
        // An extension's request that grants or refuses (UCU's access to an app): allowing and
        // denying alone, each its button that does so, as the Host picks them.
        let choice = UNNotificationCategory(identifier: "ORZEN_CHOICE", actions: [allow, deny], intentIdentifiers: [])
        center.setNotificationCategories(Set(categories + [choice]))
    }

    /// The set of buttons a waiting request takes, as the push service names it; nil for a request
    /// answered only in the app (a question, a plan, an extension's with no pair to allow and deny by).
    static func category(of request: Item) -> String? {
        let data = request.data
        guard data["request"]?.string == "permission" else { return nil }
        // An extension's: allowing and denying when the Host found its pair for them (`quick`).
        if data["choices"] != nil { return data["quick"] == nil ? nil : "ORZEN_CHOICE" }
        let session = data["canAllowForSession"]?.bool == true ? "_SESSION" : ""
        let forwarded = data["forwardedFrom"] == nil ? "" : "_FORWARDED"
        return "ORZEN_PERMISSION\(session)\(forwarded)"
    }

    /// Says, without a sound, that the button tapped did nothing. Opened, it leads to the conversation.
    @MainActor static func lapsed(_ route: NotificationRoute, title: String, identifier: String) async {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = String(localized: "请求已撤回或处理过，刚才的选择没有生效")
        if !route.conversationId.isEmpty {
            content.userInfo = NotificationRoute(hostId: route.hostId, conversationId: route.conversationId, kind: "request.closed").userInfo
        }
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
    }

    /// Hands the answer over to a machine reached; letting the conversation do anything sets its
    /// agent's mode that asks nothing first.
    @MainActor func answer(_ requestId: String, conversationId: String, on host: HostModel) async throws {
        if self == .open {
            // The mode first, so that nothing is asked in between; not for a request no longer there,
            // whose refusal would say that nothing changed.
            let asked: ItemResult = try await host.connection.request("item.get", ["id": .string(requestId)])
            guard asked.item.status == "pending" else { throw HostErrorBody(code: "expired", message: "") }
            if let mode = await Self.openMode(conversationId, on: host) {
                try await host.updated(conversationId, ["permissionMode": .string(mode)])
            } else {
                Perf.log.error("no open mode for \(conversationId, privacy: .public)")
            }
        }
        try await host.respond(to: requestId, answer)
    }

    /// The conversation's agent's mode that asks nothing, once the machine has said which agent it
    /// is and what modes that agent has.
    @MainActor private static func openMode(_ conversationId: String, on host: HostModel) async -> String? {
        for _ in 0..<100 where !Task.isCancelled {
            if let conversation = host.conversations[conversationId], let agent = host.agent(conversation.agent), !agent.permissionModes.isEmpty {
                return ComposerSettings.openMode(of: agent)
            }
            try? await Task.sleep(for: .milliseconds(200))
        }
        return nil
    }
}
