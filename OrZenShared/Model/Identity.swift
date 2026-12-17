import Foundation

enum Identity {
    private static let values = Bundle.main.object(forInfoDictionaryKey: "OrZenIdentity") as? [String: String] ?? [:]

    private static func value(_ key: String) -> String {
        guard let value = values[key], !value.isEmpty else { fatalError("Info.plist 的 OrZenIdentity 缺少 \(key)") }
        return value
    }

    private static func optional(_ key: String) -> String? {
        values[key].flatMap { $0.isEmpty ? nil : $0 }
    }

    static let bundleID = Bundle.main.bundleIdentifier ?? "OrZen"
    /// The Mac's test copy, "OrZen 测试" (`ORZEN_TEST_BUNDLE_ID`): it never reaches the user's own
    /// Hosts unless a test says so. Opened by its id without a test's arguments, it showed the user's
    /// conversations and machines in pictures taken of it (2026-12-06).
    static let isTestCopy = bundleID.hasSuffix(".dev")
    static let appGroup = value("AppGroup")
    static let appFolder = value("AppFolder")
    static let urlScheme = value("URLScheme")
    static let hostID = value("HostID")
    static let hostPort = Int(value("HostPort")) ?? 0
    static let hostFolder = value("HostFolder")
    static let pushService = URL(string: "https://" + value("PushHost"))!
    static let ucuPage = optional("UCUPage").flatMap { URL(string: "https://" + $0) }
    static let ucuDownload = optional("UCUDownload").flatMap { URL(string: "https://" + $0) }
    static let updateFeed = values["UpdateFeed"] ?? ""
}
