import Foundation
import Network

/// The app coming back to be used (the Mac waking or coming to the front, the phone's app coming
/// back to the screen) and the network changing: every machine's connection is checked then
/// rather than at its next ping, one waiting to try again tries now, and one on a later route
/// tries the earlier ones (`HostConnection.recheck`). T3 Code checks at these moments. The phone
/// stops the app soon after it leaves the screen, so coming back is when connections are most
/// often found gone.
@MainActor
final class ConnectionWatch {
    private weak var app: AppModel?
    private let monitor = NWPathMonitor()
    private var observers: [NSObjectProtocol] = []
    private var sawPath = false

    init(app: AppModel) {
        self.app = app
        for (center, name) in Device.returningNotifications {
            observers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.recheck() }
            })
        }
        monitor.pathUpdateHandler = { [weak self] path in
            Task { @MainActor in
                Tunnel.pathUpdated(path)
                self?.pathChanged()
            }
        }
        monitor.start(queue: DispatchQueue(label: Identity.bundleID + ".network", qos: .utility))
    }

    /// The first update is the network as it is now, not a change.
    private func pathChanged() {
        if sawPath { recheck() }
        sawPath = true
    }

    private func recheck() {
        app?.hosts.forEach { $0.connection.recheck() }
    }
}
