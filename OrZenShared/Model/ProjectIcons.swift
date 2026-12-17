import CryptoKit
import Foundation
import Observation
import OrZenKit

@MainActor @Observable
final class ProjectIcons {
    static let shared = ProjectIcons()

    private(set) var marks: [String: LogoMark] = [:]
    @ObservationIgnored private var asked: Set<String> = []
    @ObservationIgnored var had: ((HostModel, String, LogoMark) -> Void)?

    func mark(host: HostModel, cwd: String) -> LogoMark? {
        let key = "\(host.id)|\(cwd)"
        let name = host.projectNames[cwd]
        if asked.insert("\(key)|\(name ?? "")").inserted { load(host: host, cwd: cwd, name: name, key: key) }
        return marks[key]
    }

    func reload(host: HostModel, cwd: String) {
        load(host: host, cwd: cwd, name: host.projectNames[cwd], key: "\(host.id)|\(cwd)")
    }

    private func load(host: HostModel, cwd: String, name: String?, key: String) {
        let file = Self.folder(host.id).appendingPathComponent(Self.fileName(cwd))
        Task {
            let kept = await Task.detached(priority: .utility) { Kept.read(file) }.value
            if let mark = kept?.mark {
                marks[key] = mark
                had?(host, cwd, mark)
            }
            guard let candidates = await host.iconCandidates(cwd, name: name) else { return }
            let source = ([Self.reader] + candidates.map { "\($0.path)|\($0.size)|\($0.modifiedAt)" }).joined(separator: "\n")
            guard source != kept?.source else { return }
            var found: LogoMark?
            for candidate in candidates {
                guard let data = try? await host.file(candidate.path, limit: 4 << 20) else { continue }
                found = await Task.detached(priority: .utility) { LogoMark.make(data) }.value
                if found != nil { break }
            }
            marks[key] = found
            if let found { had?(host, cwd, found) }
            let record = Kept(source: source, png: found?.png, width: found.map { Double($0.size.width) }, height: found.map { Double($0.size.height) })
            Task.detached(priority: .utility) { record.write(file) }
        }
    }

    func check(_ request: JSONValue?, for host: HostModel) {
        guard let id = request?["id"]?.string, let svg = request?["svg"]?.string, let data = Data(base64Encoded: svg) else { return }
        Task {
            let verdict = await Task.detached(priority: .userInitiated) { () -> [String: JSONValue] in
                switch LogoMark.judge(data) {
                case .success(let mark): ["drawn": true, "mask": mark.png.map { .string($0.base64EncodedString()) } ?? .null]
                case .failure(let refusal): ["drawn": false, "reason": .string(refusal.reason)]
                }
            }.value
            try? await host.connection.send("files.iconChecked", verdict.merging(["id": .string(id)]) { $1 })
        }
    }

    private static let reader = "reader 3"

    private static func folder(_ host: String) -> URL {
        SnapshotStore.folder(host).appendingPathComponent("icons", isDirectory: true)
    }

    private static func fileName(_ cwd: String) -> String {
        SHA256.hash(data: Data(cwd.utf8)).prefix(12).map { String(format: "%02x", $0) }.joined() + ".json"
    }
}

private struct Kept: Codable, Sendable {
    var source: String
    var png: Data?
    var width: Double?
    var height: Double?

    var mark: LogoMark? {
        guard let png, let width, let height else { return nil }
        return LogoMark(png: png, size: CGSize(width: width, height: height))
    }

    static func read(_ file: URL) -> Kept? {
        (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(Kept.self, from: $0) }
    }

    func write(_ file: URL) {
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? JSONEncoder().encode(self).write(to: file, options: .atomic)
    }
}
