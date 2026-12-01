import Foundation

/// The repository's folder, and the folders of the apps' Swift sources in it: every top-level
/// OrZen… folder but the package's own and test bundles, and the package's sources.
enum RepositorySources {
    static let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent()

    static var appFolders: [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
        return names.filter { $0.hasPrefix("OrZen") && $0 != "OrZenKit" && !$0.hasSuffix("Tests") && !$0.contains(".") }
            .sorted() + ["OrZenKit/Sources"]
    }
}
