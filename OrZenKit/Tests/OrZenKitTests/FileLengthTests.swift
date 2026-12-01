import Foundation
import Testing

/// The apps' Swift sources keep to the length the Host's do (Host/test/architecture.test.ts): a file
/// past 700 lines holds more than one job and is split by job. Up to 1,500 lines is allowed only for
/// a file listed in `longFiles` with the reason it stays whole. Tests are not counted, as the Host's
/// are not.
struct FileLengthTests {
    static let limit = 700
    static let longLimit = 1_500
    /// Path from the repository's folder: why it stays whole.
    static let longFiles: [String: String] = [:]

    @Test func noFileGrowsLongEnoughToHoldSeveralJobs() throws {
        let root = RepositorySources.root
        var over: [String] = []
        for folder in RepositorySources.appFolders + ["scripts"] {
            let base = root.appendingPathComponent(folder)
            guard let files = FileManager.default.enumerator(at: base, includingPropertiesForKeys: nil) else { continue }
            for case let url as URL in files where url.pathExtension == "swift" {
                let path = String(url.path.dropFirst(root.path.count + 1))
                let lines = try String(contentsOf: url, encoding: .utf8).split(separator: "\n", omittingEmptySubsequences: false).count
                if lines > (Self.longFiles[path] == nil ? Self.limit : Self.longLimit) { over.append("\(path): \(lines)") }
            }
        }
        #expect(over.isEmpty, "按职责拆开：\(over.sorted().joined(separator: "，"))")
    }
}
