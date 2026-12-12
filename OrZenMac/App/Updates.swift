import AppKit
import OrZenKit
import Sparkle

/// The app's updates from the releases on GitHub (docs/host-in-app.md, "更新"), with Sparkle: it
/// checks the feed the identity names (ORZEN_UPDATE_FEED), downloads a newer build in the background
/// and puts it in place when the app quits; the Host the app installed then follows it
/// (`HostInstall.follow`). Once one is downloaded the gear in the sidebar says so, and Settings ›
/// 设备与连接 offers to put it in place now, the app quitting and opening again; a check can be asked
/// for there too. Sparkle's own windows never show. A build with no feed, as one from a checkout, has
/// no updater.
@MainActor @Observable
final class Updates: NSObject, SPUUpdaterDelegate {
    static let shared = Updates()

    enum State: Equatable {
        case idle
        case checking
        /// No newer version than this one.
        case current
        case downloading(String)
        /// Downloaded and waiting to be put in place, this version.
        case ready(String)
        case failed(String)
    }

    private(set) var state = State.idle
    @ObservationIgnored private var controller: SPUStandardUpdaterController?
    /// Sparkle's way to put the downloaded update in place now and open the app again.
    @ObservationIgnored private var installNow: (() -> Void)?

    /// Whether this build updates itself.
    var available: Bool { controller != nil }

    var isReady: Bool {
        if case .ready = state { true } else { false }
    }

    /// This build's version, as the releases name it.
    static var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" }

    /// The feed's address: the identity's, or, in a test build, one the test gives
    /// (`-OrZenUpdateFeed <URL>`), as a feed on this Mac.
    nonisolated static var feed: String? {
        #if ORZEN_TEST_HOOKS
        if let url = UserDefaults.standard.string(forKey: "OrZenUpdateFeed"), !url.isEmpty { return url }
        #endif
        return Identity.updateFeed.isEmpty ? nil : "https://" + Identity.updateFeed
    }

    func start() {
        guard controller == nil, Self.feed != nil else { return }
        controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: self, userDriverDelegate: nil)
    }

    /// Checks now, in the background: a newer version downloads as a scheduled check's does.
    func check() {
        guard let updater = controller?.updater, !isReady else { return }
        state = .checking
        // A scheduled check already running says how it ends.
        if !updater.sessionInProgress { updater.checkForUpdatesInBackground() }
    }

    /// Puts the downloaded update in place: the app quits and opens again.
    func install() {
        installNow?()
    }

    // MARK: Sparkle

    nonisolated func feedURLString(for updater: SPUUpdater) -> String? { Self.feed }

    nonisolated func updater(_ updater: SPUUpdater, didFindValidUpdate item: SUAppcastItem) {
        let version = item.displayVersionString
        MainActor.assumeIsolated { state = .downloading(version) }
    }

    nonisolated func updaterDidNotFindUpdate(_ updater: SPUUpdater) {
        MainActor.assumeIsolated { state = .current }
    }

    /// Asked or not, a check that failed is told only when someone asked for it.
    nonisolated func updater(_ updater: SPUUpdater, didAbortWithError error: any Error) {
        let error = error as NSError
        let message = error.localizedDescription
        let none = error.domain == SUSparkleErrorDomain && error.code == Int(SUError.noUpdateError.rawValue)
        MainActor.assumeIsolated {
            if none { state = .current } else if state == .checking { state = .failed(message) } else if !isReady { state = .idle }
        }
    }

    /// Downloaded: it still goes in when the app quits, and the app offers to put it in now.
    nonisolated func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem, immediateInstallationBlock: @escaping () -> Void) -> Bool {
        let version = item.displayVersionString
        // Sparkle calls this and runs the block on the main thread.
        nonisolated(unsafe) let block = immediateInstallationBlock
        MainActor.assumeIsolated {
            installNow = block
            state = .ready(version)
        }
        return true
    }
}

extension AppModel {
    /// The version a Host update brings: this Mac's Host's source, else another host's that has one.
    var latestHost: SourceCommit? {
        hosts.first { $0.id == LocalHost.key }?.latestSource ?? hosts.lazy.compactMap(\.latestSource).first
    }

    /// The hosts an update brings to the latest version from here.
    var hostsBehind: [HostModel] {
        let latest = latestHost
        return hosts.filter { $0.isBehind(latest) && !$0.waitsForItsApp(latest) }
    }

    /// The app or a Host has a new version to put in place: the sidebar's gear says so.
    var updateWaiting: Bool { Updates.shared.isReady || !hostsBehind.isEmpty }
}
