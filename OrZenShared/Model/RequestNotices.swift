import OrZenKit
import UserNotifications

@MainActor
enum RequestNotices {
    private struct Shown: Sendable {
        var identifier: String
        var route: NotificationRoute
    }

    static func takeBack(on host: HostModel) {
        Task {
            let shown = await shown()
            guard host.isConnected, let hostId = host.connection.hostId else { return }
            remove(shown.filter { $0.route.hostId == hostId && !waits($0.route, on: host) })
        }
    }

    static func takeBack(closed requests: [String]) async {
        remove(await shown().filter { $0.route.requestId.map(requests.contains) == true })
    }

    private static func waits(_ route: NotificationRoute, on host: HostModel) -> Bool {
        route.conversationId.isEmpty
            ? host.machineRequests.contains { $0.id == route.requestId }
            : host.conversations[route.conversationId]?.status == .waiting
    }

    private static func remove(_ shown: [Shown]) {
        guard !shown.isEmpty else { return }
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: shown.map(\.identifier))
    }

    private static func shown() async -> [Shown] {
        await withCheckedContinuation { found in
            UNUserNotificationCenter.current().getDeliveredNotifications { delivered in
                found.resume(returning: delivered.compactMap { notification in
                    let info = notification.request.content.userInfo
                    guard let route = NotificationRoute(userInfo: info) ?? NotificationRoute(machine: info), route.kind == NotificationRoute.requestKind else { return nil }
                    return Shown(identifier: notification.request.identifier, route: route)
                })
            }
        }
    }
}
