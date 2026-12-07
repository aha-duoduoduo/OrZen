import Foundation

/// The app's identity (`Config/identity.xcconfig`), as the build writes it into Info.plist's
/// `OrZenIdentity`: the app's group and folder, its link scheme, the Host on this Mac and the push
/// service. The bundle id is the bundle's own, so a test copy built with another one is told apart.
enum Identity {
    private static let values = Bundle.main.object(forInfoDictionaryKey: "OrZenIdentity") as? [String: String] ?? [:]

    private static func value(_ key: String) -> String {
        guard let value = values[key], !value.isEmpty else { fatalError("Info.plist 的 OrZenIdentity 缺少 \(key)") }
        return value
    }

    /// A value the identity may leave empty, as an address it does not have yet.
    private static func optional(_ key: String) -> String? {
        values[key].flatMap { $0.isEmpty ? nil : $0 }
    }

    static let bundleID = Bundle.main.bundleIdentifier ?? "OrZen"
    /// The Mac's test copy, "OrZen 测试" (`ORZEN_TEST_BUNDLE_ID`): it never reaches the user's own
    /// Hosts unless a test says so. Opened by its id without a test's arguments, it showed the user's
    /// conversations and machines in pictures taken of it (2026-12-06).
    static let isTestCopy = bundleID.hasSuffix(".dev")
    /// The group the app shares with the Live Activity.
    static let appGroup = value("AppGroup")
    /// The app's folder in Application Support.
    static let appFolder = value("AppFolder")
    /// Pairing links and taps on the Live Activity: `<scheme>://pair`, `<scheme>://conversation`.
    static let urlScheme = value("URLScheme")
    /// The Host on a Mac: the keychain item of its owner token.
    static let hostID = value("HostID")
    static let hostPort = Int(value("HostPort")) ?? 0
    /// The Host's folder in Application Support and Logs (Mac only).
    static let hostFolder = value("HostFolder")
    static let pushService = URL(string: "https://" + value("PushHost"))!
    /// UCU, which the Mac's first start offers to install: its page, and the zip holding UCU.app.
    static let ucuPage = optional("UCUPage").flatMap { URL(string: "https://" + $0) }
    static let ucuDownload = optional("UCUDownload").flatMap { URL(string: "https://" + $0) }
    /// Where the Mac app's updates are announced, without https://; empty for none (Mac only).
    static let updateFeed = values["UpdateFeed"] ?? ""
}
