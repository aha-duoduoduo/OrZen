import Foundation
import OrZenKit

/// What one machine's agents have (`harness-config.list`).
struct HarnessConfigList: Decodable, Sendable {
    struct Agent: Decodable, Sendable, Identifiable, Hashable {
        var id: String
        var name: String
    }

    struct Item: Decodable, Sendable {
        var kind: String
        var name: String
        var agent: String
        var hash: String
        var detail: String
        var origin: String
        var plugin: String?
        var broken: Bool?
        var disabled: Bool?
        var size: Int?
        var modified: Double?
        var description: String?
    }

    var agents: [Agent]
    var items: [Item]
}

/// Every MCP server and skill, by machine and Harness: each row an item, each column one Harness on
/// one machine. A tick copies an item there from wherever it is; the app reaches every machine, so
/// copying is reading from one and writing to another.
@MainActor @Observable
final class HarnessMatrix {
    struct Row: Identifiable, Equatable {
        var kind: String
        var name: String
        var detail: String
        var description: String
        var id: String { "\(kind)/\(name)" }
    }

    enum Cell { case absent, same, different, broken, plugin, disabled }

    /// One Harness on one machine.
    struct Place: Hashable {
        var hostId: String
        var agent: String
    }

    /// One way an item exists: where it was found first, and what it is like.
    struct Version: Identifiable {
        var host: HostModel
        var agent: HarnessConfigList.Agent
        var item: HarnessConfigList.Item
        var id: String { item.hash }
    }

    /// What a click asks before it changes anything.
    struct Pending: Identifiable {
        var row: Row
        var host: HostModel
        var agent: HarnessConfigList.Agent
        var versions: [Version]
        var canRemove: Bool
        var id: String { "\(row.id)@\(host.id)/\(agent.id)" }
    }

    private(set) var rows: [Row] = []
    private(set) var busy: Set<String> = []
    /// Each machine's answer, by machine; none for one that cannot answer.
    private var lists: [String: HarnessConfigList] = [:]
    private var items: [Place: [String: HarnessConfigList.Item]] = [:]
    private(set) var loaded = false
    var pending: Pending?
    var error: String?

    func agents(_ host: HostModel) -> [HarnessConfigList.Agent] { lists[host.id]?.agents ?? [] }
    func available(_ host: HostModel) -> Bool { lists[host.id] != nil }

    func load(_ hosts: [HostModel]) async {
        var found: [String: HarnessConfigList] = [:]
        await hosts.filter(\.isConnected).ask { try? await $0.request("harness-config.list") as HarnessConfigList } answered: { host, list in
            found[host.id] = list
        }
        lists = found
        loaded = true
        rebuild(hosts)
    }

    private func reload(_ host: HostModel, _ hosts: [HostModel]) async {
        lists[host.id] = try? await host.request("harness-config.list") as HarnessConfigList
        rebuild(hosts)
    }

    private func rebuild(_ hosts: [HostModel]) {
        var rows: [String: Row] = [:]
        items = [:]
        for host in hosts {
            for item in lists[host.id]?.items ?? [] {
                let row = Row(kind: item.kind, name: item.name, detail: Self.detail(item), description: item.description ?? "")
                items[Place(hostId: host.id, agent: item.agent), default: [:]][row.id] = item
                if rows[row.id] == nil || (rows[row.id]!.detail.isEmpty && item.broken != true) { rows[row.id] = row }
            }
        }
        self.rows = rows.values.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    private static func detail(_ item: HarnessConfigList.Item) -> String {
        if item.broken == true { return String(localized: "链接已失效") }
        if let plugin = item.plugin { return String(localized: "来自插件 \(plugin)") }
        if let size = item.size { return ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file) }
        return item.detail
    }

    /// The different copies of an item, this Mac's first, each where it was first found.
    func versions(_ row: Row, _ hosts: [HostModel]) -> [Version] {
        var seen: Set<String> = []
        return hosts.flatMap { host in
            agents(host).compactMap { agent -> Version? in
                guard let item = items[Place(hostId: host.id, agent: agent.id)]?[row.id], item.broken != true, seen.insert(item.hash).inserted else { return nil }
                return Version(host: host, agent: agent, item: item)
            }
        }
    }

    func cell(_ row: Row, _ host: HostModel, _ agent: HarnessConfigList.Agent, _ hosts: [HostModel]) -> Cell {
        guard let item = items[Place(hostId: host.id, agent: agent.id)]?[row.id] else { return .absent }
        if item.broken == true { return .broken }
        if item.origin == "plugin" { return .plugin }
        if item.hash != versions(row, hosts).first?.item.hash { return .different }
        return item.disabled == true ? .disabled : .same
    }

    func isBusy(_ row: Row, _ host: HostModel, _ agent: HarnessConfigList.Agent) -> Bool {
        busy.contains("\(row.id)@\(host.id)/\(agent.id)")
    }

    /// Nothing to bring in, or nothing that can be changed here.
    func isInert(_ row: Row, _ host: HostModel, _ agent: HarnessConfigList.Agent, _ hosts: [HostModel]) -> Bool {
        switch cell(row, host, agent, hosts) {
        case .absent: versions(row, hosts).isEmpty
        case .plugin: true
        default: false
        }
    }

    func click(_ row: Row, _ host: HostModel, _ agent: HarnessConfigList.Agent, _ hosts: [HostModel]) {
        let all = versions(row, hosts)
        switch cell(row, host, agent, hosts) {
        case .absent:
            // With one copy there is nothing to ask.
            if all.count == 1, let only = all.first {
                run(row, host, agent, hosts) { try await self.copy(row, from: only, to: host, agent) }
            } else if !all.isEmpty {
                pending = Pending(row: row, host: host, agent: agent, versions: all, canRemove: false)
            }
        case .same, .disabled, .broken:
            pending = Pending(row: row, host: host, agent: agent, versions: [], canRemove: true)
        case .different:
            let mine = items[Place(hostId: host.id, agent: agent.id)]?[row.id]?.hash
            pending = Pending(row: row, host: host, agent: agent, versions: all.filter { $0.item.hash != mine }, canRemove: true)
        case .plugin:
            break
        }
    }

    func install(_ pending: Pending, from version: Version, _ hosts: [HostModel]) {
        run(pending.row, pending.host, pending.agent, hosts) { try await self.copy(pending.row, from: version, to: pending.host, pending.agent) }
    }

    func remove(_ pending: Pending, _ hosts: [HostModel]) {
        run(pending.row, pending.host, pending.agent, hosts) {
            let _: JSONValue = try await pending.host.request("harness-config.remove", [
                "kind": .string(pending.row.kind), "agent": .string(pending.agent.id), "name": .string(pending.row.name)
            ])
        }
    }

    private func run(_ row: Row, _ host: HostModel, _ agent: HarnessConfigList.Agent, _ hosts: [HostModel], _ work: @escaping () async throws -> Void) {
        let key = "\(row.id)@\(host.id)/\(agent.id)"
        busy.insert(key)
        error = nil
        Task {
            do {
                try await work()
            } catch {
                self.error = String(localized: "\(host.name) · \(agent.name)：\(error.localizedDescription)")
            }
            await reload(host, hosts)
            busy.remove(key)
        }
    }

    private func copy(_ row: Row, from version: Version, to host: HostModel, _ agent: HarnessConfigList.Agent) async throws {
        let params: [String: JSONValue] = ["kind": .string(row.kind), "agent": .string(version.agent.id), "name": .string(row.name)]
        let target: [String: JSONValue] = ["kind": .string(row.kind), "agent": .string(agent.id), "name": .string(row.name)]
        guard row.kind == "skill" else {
            let read: JSONValue = try await version.host.request("harness-config.read", params)
            let _: JSONValue = try await host.request("harness-config.write", target.merging(["value": read["value"] ?? .null]) { $1 })
            return
        }
        // A skill can be larger than one message.
        let upload = UUID().uuidString
        var cursor = JSONValue.null
        repeat {
            let read: JSONValue = try await version.host.request("harness-config.read", params.merging(["cursor": cursor]) { $1 })
            cursor = read["value"]?["next"] ?? .null
            let _: JSONValue = try await host.request("harness-config.write", target.merging(["value": .object([
                "upload": .string(upload), "chunks": read["value"]?["chunks"] ?? .array([]), "done": .bool(cursor == .null)
            ])]) { $1 })
        } while cursor != .null
    }

    // MARK: Adding

    func addServer(name: String, server: [String: JSONValue], to places: [(HostModel, HarnessConfigList.Agent)], _ hosts: [HostModel]) async -> String? {
        await adding(places, hosts) { host, agent in
            let _: JSONValue = try await host.request("harness-config.write", [
                "kind": .string("mcp"), "agent": .string(agent.id), "name": .string(name), "value": .object(server)
            ])
        }
    }

    /// A folder on this Mac, sent to each Harness.
    func addSkill(folder: URL, to places: [(HostModel, HarnessConfigList.Agent)], _ hosts: [HostModel]) async -> String? {
        await adding(places, hosts) { host, agent in
            let upload = UUID().uuidString
            let name = folder.lastPathComponent
            let pages = try await Task.detached { try SkillFolderPages(folder: folder) }.value
            for index in pages.ranges.indices {
                let page = try await Task.detached { try pages.page(index) }.value
                let _: JSONValue = try await host.request("harness-config.write", [
                    "kind": .string("skill"), "agent": .string(agent.id), "name": .string(name),
                    "value": .object(["upload": .string(upload), "chunks": .array(page), "done": .bool(index == pages.ranges.count - 1)])
                ])
            }
        }
    }

    /// A git repository, cloned by the first Harness's machine and copied from there to the others.
    func addSkill(url: String, path: String, to places: [(HostModel, HarnessConfigList.Agent)], _ hosts: [HostModel]) async -> String? {
        guard let (first, agent) = places.first else { return nil }
        do {
            let cloned: JSONValue = try await first.request("harness-config.cloneSkill", [
                "agent": .string(agent.id), "url": .string(url), "path": .string(path)
            ])
            await reload(first, hosts)
            guard let name = cloned["name"]?.string else { return nil }
            let row = Row(kind: "skill", name: name, detail: "", description: "")
            guard let item = items[Place(hostId: first.id, agent: agent.id)]?[row.id] else { return nil }
            let source = Version(host: first, agent: agent, item: item)
            return await adding(Array(places.dropFirst()), hosts) { host, target in
                try await self.copy(row, from: source, to: host, target)
            }
        } catch {
            return String(localized: "\(first.name) · \(agent.name)：\(error.localizedDescription)")
        }
    }

    /// Each place in turn, going on past one that fails; what failed, or nil.
    private func adding(_ places: [(HostModel, HarnessConfigList.Agent)], _ hosts: [HostModel], _ work: (HostModel, HarnessConfigList.Agent) async throws -> Void) async -> String? {
        var failed: [String] = []
        for (host, agent) in places {
            do {
                try await work(host, agent)
            } catch {
                failed.append(String(localized: "\(host.name) · \(agent.name)：\(error.localizedDescription)"))
            }
        }
        for host in Set(places.map(\.0.id)).compactMap({ id in hosts.first { $0.id == id } }) { await reload(host, hosts) }
        return failed.isEmpty ? nil : failed.joined(separator: "\n")
    }
}

/// A skill folder on this Mac, cut into messages as the Host reads its own.
struct SkillFolderPages: Sendable {
    private static let pageBytes = 4 * 1024 * 1024
    private static let skipped: Set<String> = [".DS_Store", "node_modules", ".git", "__pycache__"]

    struct Part: Sendable {
        var path: String
        var file: URL
        var mode: Int
        var offset: Int
        var length: Int
    }

    let parts: [Part]
    let ranges: [Range<Int>]

    init(folder: URL) throws {
        var parts: [Part] = []
        var ranges: [Range<Int>] = []
        var start = 0
        var room = Self.pageBytes
        var visited: Set<String> = []
        for (path, file) in Self.files(in: folder, prefix: "", visited: &visited) {
            let attributes = try FileManager.default.attributesOfItem(atPath: file.path)
            let size = (attributes[.size] as? Int) ?? 0
            let mode = (attributes[.posixPermissions] as? Int) ?? 0o644
            var offset = 0
            repeat {
                let length = min(size - offset, room)
                parts.append(Part(path: path, file: file, mode: mode, offset: offset, length: length))
                offset += length
                room -= length
                if room == 0 {
                    ranges.append(start..<parts.count)
                    start = parts.count
                    room = Self.pageBytes
                }
            } while offset < size
        }
        if start < parts.count || ranges.isEmpty { ranges.append(start..<parts.count) }
        self.parts = parts
        self.ranges = ranges
    }

    func page(_ index: Int) throws -> [JSONValue] {
        try parts[ranges[index]].map { part in
            let handle = try FileHandle(forReadingFrom: part.file)
            defer { try? handle.close() }
            try handle.seek(toOffset: UInt64(part.offset))
            let data = part.length > 0 ? try handle.read(upToCount: part.length) ?? Data() : Data()
            return .object([
                "path": .string(part.path), "mode": .number(Double(part.mode)), "offset": .number(Double(part.offset)), "data": .string(data.base64EncodedString())
            ])
        }
    }

    /// Links followed, each to what it points at, as the Host does; a folder reached twice counts once.
    private static func files(in folder: URL, prefix: String, visited: inout Set<String>) -> [(String, URL)] {
        guard visited.insert(folder.resolvingSymlinksInPath().path).inserted else { return [] }
        let names = ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []).filter { !skipped.contains($0) }.sorted()
        var found: [(String, URL)] = []
        for name in names {
            let url = folder.appendingPathComponent(name).resolvingSymlinksInPath()
            var isFolder: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isFolder) else { continue }
            if isFolder.boolValue {
                found += files(in: url, prefix: "\(prefix)\(name)/", visited: &visited)
            } else {
                found.append(("\(prefix)\(name)", url))
            }
        }
        return found
    }
}
