import Foundation

/// Notifications a view or controller listens for, on the main queue, let go when it goes: the
/// center would otherwise keep each listener, however many times a page was opened.
final class Notices: @unchecked Sendable {
    private var tokens: [NSObjectProtocol] = []

    func observe(_ name: Notification.Name, object: Any? = nil, _ handle: @escaping @Sendable (Notification) -> Void) {
        tokens.append(NotificationCenter.default.addObserver(forName: name, object: object, queue: .main, using: handle))
    }

    deinit { tokens.forEach(NotificationCenter.default.removeObserver) }
}
