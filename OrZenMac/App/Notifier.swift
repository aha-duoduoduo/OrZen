import AppKit
import OrZenKit
import UserNotifications

/// Tells you, while you are not looking at OrZen, that a conversation on any machine OrZen is
/// connected to needs you or has ended a turn: a system notification that opens it, and the Dock
/// icon counting the conversations waiting for you. What is worth telling, and in which words, is
/// `Attention`'s, shared with the other devices; this decides only when, and shows it.
/// Only changes pushed while connected notify; catching up after a launch does not.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    static let doneKey = "orzen.notify.done"
    static let waitingKey = "orzen.notify.waiting"

    private let app: AppModel
    /// Brings the main window back, closed or not.
    private let showWindow: () -> Void
    private let center = UNUserNotificationCenter.current()
    private var badge: Observing?
    private var opened: Observing?
    /// The screen is locked or asleep: OrZen in front is not being looked at.
    private var screenOff = false
    /// The switches as last checked against the system's permission.
    private var switches: [Bool] = []
    /// Whether the system may be asked for the permission: not while the first start shows, whose
    /// opening its alert would cover; it asks once the conversations are imported (`startAsking`).
    private var asks: Bool

    init(app: AppModel, asks: Bool, showWindow: @escaping () -> Void) {
        self.app = app
        self.asks = asks
        self.showWindow = showWindow
        super.init()
        UserDefaults.standard.register(defaults: [Self.doneKey: true, Self.waitingKey: true])
        center.delegate = self
        NotificationButton.register(on: center)
        app.forEachHost { [weak self] host in
            host.onStatusChange = { [weak self, weak host] old, new in
                guard let self, let host else { return }
                if old.status == .waiting { RequestNotices.takeBack(on: host) }
                self.changed(host: host, from: old, to: new)
            }
            host.onRequests = { [weak host] in
                if let host { RequestNotices.takeBack(on: host) }
            }
        }
        badge = Observing { [weak self] in self?.updateBadge() }
        opened = Observing { [weak self] in
            guard let self, case .conversation(let key, let id) = self.app.selection, let hostId = self.app.host(key)?.connection.hostId else { return }
            self.center.removeDeliveredNotifications(withIdentifiers: NotificationRoute(hostId: hostId, conversationId: id, kind: "").identifiers)
        }
        watchScreen()
        // Asked at once (after the first start), rather than when the first notice comes; checked again on coming back,
        // as System Settings may have changed it meanwhile, and when the switches here change.
        checkPermission()
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.checkPermission() }
        }
        NotificationCenter.default.addObserver(forName: UserDefaults.didChangeNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.wanted != self.switches else { return }
                self.checkPermission()
            }
        }
    }

    private var wanted: [Bool] { [Self.waitingKey, Self.doneKey].map { UserDefaults.standard.bool(forKey: $0) } }

    func startAsking() {
        guard !asks else { return }
        asks = true
        checkPermission()
    }

    /// Blocked only matters while OrZen is set to notify: turned off here too, it was meant.
    private func checkPermission() {
        switches = wanted
        let wanted = switches.contains(true)
        Task {
            var status = await center.notificationSettings().authorizationStatus
            if status == .notDetermined, wanted, asks {
                _ = try? await center.requestAuthorization(options: [.alert, .sound])
                status = await center.notificationSettings().authorizationStatus
            }
            let blocked = wanted && status == .denied
            if app.notificationsBlocked != blocked { app.notificationsBlocked = blocked }
        }
    }

    /// The system's notification settings for this app, where they are allowed again.
    static func openSystemSettings() {
        let id = Identity.bundleID
        if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(id)") {
            NSWorkspace.shared.open(url)
        }
    }

    private func updateBadge() {
        let count = app.hosts.reduce(0) { $0 + $1.counts.badge }
        let label = count > 0 ? "\(count)" : nil
        if NSApp.dockTile.badgeLabel != label { NSApp.dockTile.badgeLabel = label }
    }

    /// You are looking at OrZen: it is in front, one of its windows shows, and the screen is on.
    private var looking: Bool {
        NSApp.isActive && !screenOff && NSApp.keyWindow?.occlusionState.contains(.visible) == true
    }

    private func changed(host: HostModel, from old: Conversation, to new: Conversation) {
        guard let attention = Attention.of(old: old, new: new), let hostId = host.connection.hostId else { return }
        guard UserDefaults.standard.bool(forKey: attention == .waiting ? Self.waitingKey : Self.doneKey), !looking else { return }
        Task {
            guard let found = await host.notice(attention, for: new), !looking else { return }
            // Settled while its words were read: nothing would take it back any more.
            if attention == .waiting, host.conversations[new.id]?.status != .waiting { return }
            let route = NotificationRoute(hostId: hostId, conversationId: new.id, kind: attention.kind, requestId: found.request?.id)
            // The group it stacks in, as the push service's: its project on its machine, or the chats.
            let thread = new.isProject ? "\(hostId)|\(new.projectPath)" : "chats"
            let buttons = found.request.flatMap(NotificationButton.category(of:))
            post(found.notice, route: route, place: app.place(of: new, on: host), thread: thread, sound: attention == .waiting, buttons: buttons)
        }
    }

    /// `buttons`: the category whose buttons answer the request from the notification.
    private func post(_ notice: AttentionNotice, route: NotificationRoute, place: String, thread: String, sound: Bool, buttons: String?) {
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.subtitle = place
        content.body = notice.body
        content.userInfo = route.userInfo
        content.threadIdentifier = thread
        if let buttons { content.categoryIdentifier = buttons }
        if sound { content.sound = .default }
        let request = UNNotificationRequest(identifier: route.identifier, content: content, trigger: nil)
        center.removeDeliveredNotifications(withIdentifiers: route.identifiers.filter { $0 != route.identifier })
        Task {
            do { try await center.add(request) } catch { Perf.log.error("notification: \(error.localizedDescription, privacy: .public)") }
        }
    }

    private func watchScreen() {
        let distributed = DistributedNotificationCenter.default()
        let workspace = NSWorkspace.shared.notificationCenter
        let off: [(NotificationCenter, String, Bool)] = [
            (distributed, "com.apple.screenIsLocked", true), (distributed, "com.apple.screenIsUnlocked", false),
            (workspace, NSWorkspace.screensDidSleepNotification.rawValue, true), (workspace, NSWorkspace.screensDidWakeNotification.rawValue, false),
        ]
        for (center, name, isOff) in off {
            center.addObserver(forName: Notification.Name(name), object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.screenOff = isOff }
            }
        }
    }

    /// Opening a notification, one OrZen posted or one the push service sent, opens its
    /// conversation on the machine it came from, in the main window even when it was closed.
    /// Launched by it, the machine is known by its ID only once it has said hello: waited for.
    /// A button answers the request instead, the window left as it is; not handed over, the
    /// conversation opens for it to be answered there.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let route = NotificationRoute(userInfo: response.notification.request.content.userInfo) else { return }
        let title = response.notification.request.content.title
        if let button = NotificationButton(rawValue: response.actionIdentifier), await answer(button, route: route, title: title) { return }
        await MainActor.run {
            showWindow()
            NSApp.activate()
        }
        for _ in 0..<60 {
            if await MainActor.run(body: { app.host(hostId: route.hostId) != nil }) { break }
            try? await Task.sleep(for: .milliseconds(500))
        }
        await MainActor.run { app.openNoticed(route) }
    }

    /// Whether the answer got there, or the request was settled already, which a notification says.
    private func answer(_ button: NotificationButton, route: NotificationRoute, title: String) async -> Bool {
        for _ in 0..<60 {
            if app.host(hostId: route.hostId)?.isConnected == true { break }
            try? await Task.sleep(for: .milliseconds(500))
        }
        guard let requestId = route.requestId, let host = app.host(hostId: route.hostId), host.isConnected else { return false }
        do {
            try await button.answer(requestId, conversationId: route.conversationId, on: host)
            return true
        } catch let error as HostErrorBody where error.code == "expired" {
            await NotificationButton.lapsed(route, title: title, identifier: "\(route.hostId):\(route.conversationId)")
            return true
        } catch {
            Perf.log.error("not answered from a notification: \(error.localizedDescription, privacy: .public)")
            return false
        }
    }

    /// Notices are posted only while you are not looking; one that arrives as you come back still shows.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }
}
