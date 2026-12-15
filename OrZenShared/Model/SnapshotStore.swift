import Foundation
import OrZenKit

/// The local copy of what a Host last sent, so the window shows the sidebar and the open
/// conversation before the connection is up. The list is in `ConversationList`'s binary form; each
/// conversation's items are JSON.
/// A file's newest version waits (the list half a second, a conversation five) as what makes it, then is made and written once, on
/// the store's queue: a conversation being written changes many times a second, and each version
/// used to be sorted on the main thread and encoded before the burst was coalesced. What waits is
/// written before the app stops (`Device.leavingNotification`).
final class SnapshotStore: @unchecked Sendable {
    struct Conversations: Sendable {
        var seq: Int
        var conversations: [Conversation]
    }

    struct ConversationSnapshot: Codable, Sendable {
        var seq: Int
        var hasMoreBefore: Bool
        var items: [Item]
        var turns: [Turn]
        /// Work the Host will still do by itself; none in copies kept before they were.
        var tasks: [HostTask]?
        var scrollAnchor: ScrollAnchor?
        /// Of a conversation that is cut, all its sections and the records of those it opens with, in
        /// place of `items`, and how high the rows of the others are.
        var outline: SectionOutline?
        var sections: [SectionContent]?
        var heights: SectionHeights?
    }

    private let folder: URL
    let sections: SectionStore
    private let queue = DispatchQueue(label: "orzen.snapshots", qos: .utility)
    /// By file, what makes its newest version; only read and changed on `queue`.
    private var pending: [String: @Sendable () -> Data?] = [:]
    private var leaving: NSObjectProtocol?

    /// This app's folder in Application Support; the test copy (another bundle id) keeps its own.
    static let appFolder: URL = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent(Identity.appFolder, isDirectory: true)
    }()

    /// Where a machine's copy is kept; its projects' marks are kept in it too.
    static func folder(_ hostKey: String) -> URL { appFolder.appendingPathComponent("Cache/\(hostKey)", isDirectory: true) }

    init(hostKey: String) {
        folder = Self.folder(hostKey)
        sections = SectionStore(machine: folder)
        try? FileManager.default.createDirectory(at: folder.appendingPathComponent("c"), withIntermediateDirectories: true)
        leaving = NotificationCenter.default.addObserver(forName: Device.leavingNotification, object: nil, queue: nil) { [weak self] _ in
            self?.flush()
        }
    }

    deinit {
        if let leaving { NotificationCenter.default.removeObserver(leaving) }
    }

    /// Writes what is waiting now, before returning.
    func flush() {
        queue.sync {
            for name in Array(pending.keys) { write(name) }
        }
    }

    func loadConversations() -> Conversations? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent("conversations.bin")),
              let list = ConversationList.decode(data) else { return nil }
        return Conversations(seq: list.seq, conversations: list.conversations)
    }

    func loadConversation(_ id: String) -> ConversationSnapshot? { load("c/\(id).json") }

    /// The archived conversations as the Host last listed them, and the tag it gave with them: they
    /// are in the list kept here, so only a change of them is sent again.
    struct ArchivedListing: Codable, Sendable {
        var tag: String
        var ids: [String]
    }

    func loadArchivedListing() -> ArchivedListing? { load("archived.json") }
    func save(_ listing: ArchivedListing) { save(as: "archived.json") { try? JSONEncoder().encode(listing) } }

    func save(seq: Int, conversations: [String: Conversation]) {
        save(as: "conversations.bin") { ConversationList.encode(seq: seq, Array(conversations.values)) }
    }

    func save(_ snapshot: @escaping @Sendable () -> ConversationSnapshot, id: String) {
        save(as: "c/\(id).json", after: 5) {
            do { return try JSONEncoder().encode(snapshot()) } catch {
                Perf.log.error("copy of \(id, privacy: .public) not encoded: \(error.localizedDescription, privacy: .public)")
                return nil
            }
        }
    }
    /// A conversation's copy, and its write waiting to happen: a write left waiting would put
    /// the copy back after it went.
    func remove(_ id: String) {
        sections.remove(id)
        let name = "c/\(id).json"
        let url = folder.appendingPathComponent(name)
        queue.async {
            self.pending[name] = nil
            try? FileManager.default.removeItem(at: url)
        }
    }

    /// The copies of conversations other than these.
    func prune(keeping ids: Set<String>) {
        sections.prune(keeping: ids)
        SectionStore.trim()
        let folder = folder.appendingPathComponent("c")
        queue.async {
            for name in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] where name.hasSuffix(".json") {
                let id = String(name.dropLast(5))
                guard !ids.contains(id), self.pending["c/\(name)"] == nil else { continue }
                try? FileManager.default.removeItem(at: folder.appendingPathComponent(name))
            }
        }
    }

    private func load<T: Decodable>(_ name: String) -> T? {
        guard let data = try? Data(contentsOf: folder.appendingPathComponent(name)) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }

    /// The latest version per file wins; a burst of changes is made and written once, this long after
    /// the first. What is missing of an older copy comes from the Host as it is shown.
    private func save(as name: String, after seconds: Double = 0.5, make: @escaping @Sendable () -> Data?) {
        queue.async {
            let first = self.pending[name] == nil
            self.pending[name] = make
            guard first else { return }
            self.queue.asyncAfter(deadline: .now() + seconds) { self.write(name) }
        }
    }

    /// On `queue`.
    private func write(_ name: String) {
        guard let make = pending.removeValue(forKey: name), let data = make() else { return }
        do { try data.write(to: folder.appendingPathComponent(name), options: .atomic) } catch {
            Perf.log.error("copy \(name, privacy: .public) not written: \(error.localizedDescription, privacy: .public)")
        }
    }
}

/// The cached list as the app uses it: by id, and in the sidebar's order.
struct LoadedList: Sendable {
    var seq: Int
    var conversations: [String: Conversation]
    var sidebar: SidebarIndex

    init(_ cached: SnapshotStore.Conversations) {
        seq = cached.seq
        conversations = Dictionary(cached.conversations.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        sidebar = SidebarIndex(conversations.values)
    }
}
