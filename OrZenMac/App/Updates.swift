import AppKit
import Sparkle

/// The app's updates from the releases on GitHub (docs/host-in-app.md, "更新"), with Sparkle: it
/// checks the feed the identity names (ORZEN_UPDATE_FEED), downloads a newer build in the background
/// and puts it in place when the app quits; the Host the app installed then follows it
/// (`HostInstall.follow`). A build with no feed, as one from a checkout, has no updater.
@MainActor
final class Updates: NSObject, SPUUpdaterDelegate {
    static let shared = Updates()
    private var controller: SPUStandardUpdaterController?

    /// Whether this build updates itself.
    var available: Bool { controller != nil }

    func start() {
        guard controller == nil, !Identity.updateFeed.isEmpty else { return }
        controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: nil)
    }

    @objc func checkForUpdates(_ sender: Any?) {
        controller?.checkForUpdates(sender)
    }

    nonisolated func feedURLString(for updater: SPUUpdater) -> String? {
        "https://" + Identity.updateFeed
    }
}
