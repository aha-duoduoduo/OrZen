import Foundation
import OrZenKit

/// Sections of long conversations fetched from a machine, kept on this device so that reading
/// them again does not fetch them again: a compressed file each, by conversation, named by where
/// the section starts and the last change in it, so one that changed since is not found. What was
/// read longest ago goes once they take more than `most`, all of the app's machines together;
/// a conversation's go with it, and a machine's with its folder.
struct SectionStore: Sendable {
    /// The device's share for them: some two hundred long conversations.
    static let most = 200 << 20
    private static let queue = DispatchQueue(label: "orzen.sections", qos: .utility)
    private let folder: URL

    /// `machine`: the folder of the machine's copies.
    init(machine: URL) { folder = machine.appendingPathComponent("s", isDirectory: true) }

    private func file(_ conversation: String, _ start: Int, _ seq: Int) -> URL {
        folder.appendingPathComponent("\(conversation)/\(start)-\(seq)")
    }

    /// Read off the main thread.
    func load(_ conversation: String, start: Int, seq: Int) -> SectionContent? {
        var url = file(conversation, start, seq)
        guard let data = try? Data(contentsOf: url), let plain = try? (data as NSData).decompressed(using: .lzfse) as Data,
              let section = try? JSONDecoder().decode(SectionContent.self, from: plain), section.start == start, section.seq == seq else { return nil }
        // Read now: the last to go.
        var values = URLResourceValues()
        values.contentModificationDate = Date()
        try? url.setResourceValues(values)
        return section
    }

    func save(_ sections: [SectionContent], of conversation: String) {
        Self.queue.async {
            let own = folder.appendingPathComponent(conversation)
            try? FileManager.default.createDirectory(at: own, withIntermediateDirectories: true)
            let there = (try? FileManager.default.contentsOfDirectory(atPath: own.path)) ?? []
            for section in sections {
                for name in there where name.hasPrefix("\(section.start)-") { try? FileManager.default.removeItem(at: own.appendingPathComponent(name)) }
                guard let data = try? JSONEncoder().encode(section), let packed = try? (data as NSData).compressed(using: .lzfse) as Data else { continue }
                try? packed.write(to: file(conversation, section.start, section.seq), options: .atomic)
            }
        }
    }

    func remove(_ conversation: String) {
        let own = folder.appendingPathComponent(conversation)
        Self.queue.async { try? FileManager.default.removeItem(at: own) }
    }

    /// The sections of conversations other than these.
    func prune(keeping ids: Set<String>) {
        Self.queue.async {
            for id in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] where !ids.contains(id) {
                try? FileManager.default.removeItem(at: folder.appendingPathComponent(id))
            }
        }
    }

    /// Once a launch, as the copies of conversations no longer listed go.
    static func trim(to most: Int = most, in machines: URL = SnapshotStore.appFolder.appendingPathComponent("Cache")) {
        queue.async {
            let keys: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey, .isRegularFileKey]
            var files: [(url: URL, size: Int, read: Date)] = []
            for machine in (try? FileManager.default.contentsOfDirectory(at: machines, includingPropertiesForKeys: nil)) ?? [] {
                let found = FileManager.default.enumerator(at: machine.appendingPathComponent("s"), includingPropertiesForKeys: Array(keys))
                while let url = found?.nextObject() as? URL {
                    guard let values = try? url.resourceValues(forKeys: keys), values.isRegularFile == true else { continue }
                    files.append((url, values.fileSize ?? 0, values.contentModificationDate ?? .distantPast))
                }
            }
            var total = files.reduce(0) { $0 + $1.size }
            guard total > most else { return }
            // A tenth below, so that each section kept after this does not have to look again.
            for file in files.sorted(by: { $0.read < $1.read }) {
                guard total > most / 10 * 9 else { break }
                try? FileManager.default.removeItem(at: file.url)
                total -= file.size
            }
        }
    }
}
