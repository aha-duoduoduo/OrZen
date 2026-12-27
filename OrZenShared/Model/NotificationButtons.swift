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

    @MainActor static func register(on center: UNUserNotificationCenter) {
        func button(_ action: Self, _ title: String, _ symbol: String, destructive: Bool = false) -> UNNotificationAction {
            UNNotificationAction(identifier: action.rawValue, title: title, options: destructive ? [.destructive] : [],
                                 icon: UNNotificationActionIcon(systemImageName: symbol))
        }
        let allow = button(.allow, String(localized: "允许"), ChoiceSymbols.allow)
        let session = button(.allowForSession, String(localized: "本对话都允许"), ChoiceSymbols.allowAll)
        let deny = button(.deny, String(localized: "拒绝"), ChoiceSymbols.deny, destructive: true)
        let open = button(.open, String(localized: "完全放开"), ChoiceSymbols.open)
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

    static func category(of request: Item) -> String? {
        let offered = offered(by: request)
        guard !offered.isEmpty else { return nil }
        if request.data["choices"] != nil { return "ORZEN_CHOICE" }
        return "ORZEN_PERMISSION\(offered.contains(.allowForSession) ? "_SESSION" : "")\(offered.contains(.open) ? "" : "_FORWARDED")"
    }

    private static func offered(by request: Item) -> [Self] {
        let data = request.data
        guard data["request"]?.string == "permission" else { return [] }
        if data["choices"] != nil { return data["quick"] == nil ? [] : [.allow, .deny] }
        return [.allow, .deny] + (data["canAllowForSession"]?.bool == true ? [.allowForSession] : []) + (data["forwardedFrom"] == nil ? [.open] : [])
    }

    @MainActor static func lapsed(_ route: NotificationRoute, title: String, identifier: String) async {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = String(localized: "请求已撤回或处理过，刚才的选择没有生效")
        if !route.conversationId.isEmpty {
            content.userInfo = NotificationRoute(hostId: route.hostId, conversationId: route.conversationId, kind: "request.closed").userInfo
        }
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
    }

    @MainActor func answer(_ requestId: String, conversationId: String, on host: HostModel) async throws {
        // By the Host's word, not by the button: the push service names the buttons shown, and
        // allowing a plan starts it.
        let asked: Item
        if conversationId.isEmpty {
            let listed: MachineRequests = try await host.connection.request("requests.list")
            guard let waiting = listed.requests.first(where: { $0.id == requestId }) else { throw HostErrorBody(code: "expired", message: "") }
            asked = waiting
        } else {
            let found: ItemResult = try await host.connection.request("item.get", ["id": .string(requestId)])
            asked = found.item
            guard asked.conversationId == conversationId else { throw HostErrorBody(code: "invalid", message: "another conversation's request") }
        }
        guard asked.status == "pending" else { throw HostErrorBody(code: "expired", message: "") }
        guard Self.offered(by: asked).contains(self) else { throw HostErrorBody(code: "invalid", message: "\(rawValue) is not offered by this request") }
        let mode = self == .open ? await Self.openMode(conversationId, on: host) : nil
        try await host.respond(to: requestId, answer)
        guard self == .open else { return }
        // Only once the answer is taken: one denied on another device meanwhile must not leave the
        // conversation open.
        do {
            guard let mode else { throw CancellationError() }
            try await host.updated(conversationId, ["permissionMode": .string(mode)])
        } catch {
            Perf.log.error("not opened \(conversationId, privacy: .public): \(error.localizedDescription, privacy: .public)")
        }
    }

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
