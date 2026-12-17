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
        case current
        case downloading(String)
        case ready(String)
        case failed(String)
    }

    private(set) var state = State.idle
    @ObservationIgnored private var controller: SPUStandardUpdaterController?
    @ObservationIgnored private var installNow: (() -> Void)?

    var available: Bool { controller != nil }

    var isReady: Bool {
        if case .ready = state { true } else { false }
    }

    static var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "" }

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

    func check() {
        guard let updater = controller?.updater, !isReady else { return }
        state = .checking
        if !updater.sessionInProgress { updater.checkForUpdatesInBackground() }
    }

    func install() {
        installNow?()
    }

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
    var latestHost: SourceCommit? {
        hosts.first { $0.id == LocalHost.key }?.latestSource ?? hosts.lazy.compactMap(\.latestSource).first
    }

    var hostsBehind: [HostModel] {
        let latest = latestHost
        return hosts.filter { $0.isBehind(latest) && !$0.waitsForItsApp(latest) }
    }

    var updateWaiting: Bool { Updates.shared.isReady || !hostsBehind.isEmpty }
}
