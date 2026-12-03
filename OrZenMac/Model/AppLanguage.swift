import AppKit

/// The app's language on this Mac: the system's, or 简体中文 or English whatever the system's is.
/// Kept in the app's own defaults (`AppleLanguages`), which the system reads as the app starts: a
/// change shows once it opens again, and the Hosts hear it then (`HostConnection.language`).
enum AppLanguage: String, CaseIterable, Identifiable {
    case system, chinese = "zh-Hans", english = "en"
    var id: String { rawValue }

    private static let key = "AppleLanguages"

    static var saved: AppLanguage {
        let domain = UserDefaults.standard.persistentDomain(forName: Bundle.main.bundleIdentifier ?? "")
        guard let own = domain?[key] as? [String], let first = own.first else { return .system }
        if first.hasPrefix("zh") { return .chinese }
        return first.hasPrefix("en") ? .english : .system
    }

    func save() {
        if self == .system { UserDefaults.standard.removeObject(forKey: Self.key) } else { UserDefaults.standard.set([rawValue], forKey: Self.key) }
    }

    /// The language the app shows in with this choice.
    var resolved: String {
        let system = UserDefaults.standard.persistentDomain(forName: UserDefaults.globalDomain)?[Self.key] as? [String] ?? []
        let preferences = self == .system ? system : [rawValue]
        return Bundle.preferredLocalizations(from: Bundle.main.localizations, forPreferences: preferences).first ?? Self.running
    }

    /// The language the app shows in now.
    static var running: String { Bundle.main.preferredLocalizations.first ?? "zh-Hans" }

    var title: String {
        switch self {
        case .system: String(localized: "跟随系统")
        case .chinese: "简体中文"
        case .english: "English"
        }
    }

    /// Quits and opens again, with the arguments it was opened with, once this one has gone.
    @MainActor static func relaunch() {
        let task = Process()
        task.executableURL = URL(fileURLWithPath: "/bin/sh")
        let script = "while kill -0 \(ProcessInfo.processInfo.processIdentifier) 2>/dev/null; do sleep 0.1; done; exec /usr/bin/open \"$0\" --args \"$@\""
        task.arguments = ["-c", script, Bundle.main.bundleURL.path] + ProcessInfo.processInfo.arguments.dropFirst()
        do { try task.run() } catch { return }
        NSApp.terminate(nil)
    }
}
