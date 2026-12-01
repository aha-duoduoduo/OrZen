import OrZenKit
import SwiftUI

/// What one machine's Pi has (`pi-config.list`).
private struct PiConfigList: Decodable, Sendable {
    struct Item: Decodable, Sendable {
        var kind: String
        var name: String
        var hash: String
        var detail: String
    }

    var items: [Item]
}

private struct PiConfigValue: Decodable, Sendable {
    var value: JSONValue
}

/// What Pi has, machine by machine: each row an item, each column a machine. A tick puts an item on
/// a machine from the first machine that has it, or takes it off; a mark says a machine's differs.
/// The app reaches every machine, so copying is reading from one and writing to the other.
@MainActor @Observable
final class PiMatrix {
    struct Row: Identifiable, Equatable {
        var kind: String
        var name: String
        var detail: String
        var id: String { "\(kind)/\(name)" }
    }

    enum Cell { case absent, same, different }

    /// What a click would change that cannot be undone from here.
    struct Pending: Identifiable {
        var row: Row
        var host: HostModel
        var source: HostModel?
        var id: String { "\(row.id)@\(host.id)" }
    }

    private(set) var rows: [Row] = []
    private(set) var hashes: [String: [String: String]] = [:]
    private(set) var busy: Set<String> = []
    var pending: Pending?
    var error: String?

    func available(_ host: HostModel) -> Bool { hashes[host.id] != nil }

    func load(_ hosts: [HostModel]) async {
        var found: [String: [PiConfigList.Item]] = [:]
        await hosts.filter(\.isConnected).ask { host -> [PiConfigList.Item]? in
            (try? await host.request("pi-config.list") as PiConfigList)?.items
        } answered: { host, answer in
            found[host.id] = answer
        }
        var rows: [String: Row] = [:]
        hashes = [:]
        // In the machines' order, this Mac first, whichever answered first.
        for host in hosts {
            guard let answer = found[host.id] else { continue }
            var mine: [String: String] = [:]
            for item in answer {
                let row = Row(kind: item.kind, name: item.name, detail: item.detail)
                mine[row.id] = item.hash
                if rows[row.id] == nil || host.id == LocalHost.key { rows[row.id] = row }
            }
            hashes[host.id] = mine
        }
        self.rows = rows.values.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    /// The machine an item comes from: the first that has it, this Mac before the others.
    func source(_ row: Row, _ hosts: [HostModel]) -> HostModel? {
        hosts.first { hashes[$0.id]?[row.id] != nil }
    }

    /// The machines a change made from the source goes to: those with the same copy, the source among them.
    func targets(_ row: Row, _ hosts: [HostModel]) -> [HostModel] {
        hosts.filter { cell(row, $0, hosts) == .same }
    }

    func cell(_ row: Row, _ host: HostModel, _ hosts: [HostModel]) -> Cell {
        guard let hash = hashes[host.id]?[row.id] else { return .absent }
        guard let source = source(row, hosts) else { return .same }
        return hashes[source.id]?[row.id] == hash ? .same : .different
    }

    func isBusy(_ row: Row, _ host: HostModel) -> Bool { busy.contains("\(row.id)@\(host.id)") }

    func click(_ row: Row, _ host: HostModel, _ hosts: [HostModel]) {
        switch cell(row, host, hosts) {
        case .absent:
            guard let source = source(row, hosts) else { return }
            run(row, host, hosts) { try await self.copy(row, from: source, to: host) }
        case .same: pending = Pending(row: row, host: host, source: nil)
        case .different: pending = Pending(row: row, host: host, source: source(row, hosts))
        }
    }

    /// Goes ahead with what was confirmed: over the machine's own from the source, or off it.
    func confirm(_ pending: Pending, _ hosts: [HostModel]) {
        run(pending.row, pending.host, hosts) {
            if let source = pending.source {
                try await self.copy(pending.row, from: source, to: pending.host)
            } else {
                try await self.remove(pending.row, from: pending.host)
            }
        }
    }

    private func run(_ row: Row, _ host: HostModel, _ hosts: [HostModel], _ work: @escaping () async throws -> Void) {
        let key = "\(row.id)@\(host.id)"
        busy.insert(key)
        error = nil
        Task {
            do {
                try await work()
            } catch {
                self.error = String(localized: "\(host.name)：\(error.localizedDescription)")
            }
            // What Pi lists changes with its providers and extensions.
            host.refreshAgents()
            await load(hosts)
            busy.remove(key)
        }
    }

    private func copy(_ row: Row, from source: HostModel, to host: HostModel) async throws {
        let params: [String: JSONValue] = ["kind": .string(row.kind), "name": .string(row.name)]
        let read: PiConfigValue = try await source.request("pi-config.read", params)
        let _: JSONValue = try await host.request("pi-config.write", params.merging(["value": read.value]) { $1 })
    }

    private func remove(_ row: Row, from host: HostModel) async throws {
        let _: JSONValue = try await host.request("pi-config.remove", ["kind": .string(row.kind), "name": .string(row.name)])
    }
}

/// Pi's model providers and extensions across the machines, under Pi's card on the Harness page:
/// each a row, each machine a column. Its prompt templates are the prompts page's, the same on
/// every machine.
struct PiTables: View {
    var model: SettingsModel
    @State private var matrix = PiMatrix()
    @State private var editing: PiMatrix.Row?

    /// Room for a row's way into its details, the provider's models.
    private static let openWidth: CGFloat = 22

    /// Wide enough for the longest machine's name, all alike, within reason.
    private var columnWidth: CGFloat {
        min(max(54, CGFloat(hosts.map(\.name.count).max() ?? 0) * 7.5), 96)
    }

    private static let groups: [(kind: String, title: String)] = [
        ("provider", String(localized: "Pi 模型提供方")), ("extension", String(localized: "Pi 扩展"))
    ]

    private var hosts: [HostModel] { model.app.hosts }

    var body: some View {
        // The loading hangs on the page's own stack: an empty view before it added a gap at the top.
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Self.groups, id: \.kind) { group in
                let rows = matrix.rows.filter { $0.kind == group.kind }
                if !rows.isEmpty {
                    SectionLabelText(text: group.title)
                    SettingsCard {
                        header
                        ForEach(rows) { row in
                            SettingsRow(title: row.name, detail: row.detail) { cells(row) }
                                .overlay(alignment: .leading) { opener(row) }
                        }
                    }
                }
            }
            if let error = matrix.error {
                SettingsNote(text: error, color: Theme.fail)
            }
            if !matrix.rows.isEmpty {
                SettingsNote(text: String(localized: "已打开的对话要重新打开才会读到改动"))
            }
        }
        .task(id: hosts.filter(\.isConnected).map(\.id)) { await matrix.load(hosts) }
        .confirmationDialog(title(matrix.pending), isPresented: Binding(get: { matrix.pending != nil }, set: { if !$0 { matrix.pending = nil } }), titleVisibility: .visible, presenting: matrix.pending) { pending in
            Button(pending.source == nil ? String(localized: "移除") : String(localized: "覆盖"), role: .destructive) { matrix.confirm(pending, hosts) }
        }
        .sheet(item: $editing) { row in
            if let source = matrix.source(row, hosts) {
                PiModelsSheet(provider: row.name, source: source, targets: matrix.targets(row, hosts), app: model.app) {
                    Task { await matrix.load(hosts) }
                }
            }
        }
    }

    /// A provider's name opens its models, as the arrow after its machines does.
    @ViewBuilder private func opener(_ row: PiMatrix.Row) -> some View {
        if row.kind == "provider", matrix.source(row, hosts) != nil {
            Button { editing = row } label: { Color.clear.contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .padding(.trailing, CGFloat(hosts.count) * columnWidth + Self.openWidth + 16)
                .accessibilityLabel(String(localized: "\(row.name) 的模型"))
        }
    }

    private func title(_ pending: PiMatrix.Pending?) -> String {
        guard let pending else { return "" }
        if let source = pending.source { return String(localized: "用“\(source.name)”的“\(pending.row.name)”覆盖“\(pending.host.name)”的？") }
        return String(localized: "从“\(pending.host.name)”移除“\(pending.row.name)”？")
    }

    private var header: some View {
        HStack(spacing: 0) {
            Spacer(minLength: 0)
            ForEach(hosts) { host in
                Text(verbatim: host.name).font(.orzenMeta).foregroundStyle(Color(matrix.available(host) ? Theme.t2 : Theme.t3))
                    .lineLimit(1).frame(width: columnWidth)
                    .help(matrix.available(host) ? host.name : String(localized: "\(host.name)：连不上，或 Host 版本太旧"))
            }
            Color.clear.frame(width: Self.openWidth, height: 1)
        }
        .padding(EdgeInsets(top: 10, leading: 16, bottom: 6, trailing: 16))
    }

    private func cells(_ row: PiMatrix.Row) -> some View {
        HStack(spacing: 0) {
            ForEach(hosts) { host in
                cell(row, host).frame(width: columnWidth)
            }
            if row.kind == "provider", matrix.source(row, hosts) != nil {
                Button { editing = row } label: {
                    SettingsChevron().frame(width: Self.openWidth, height: 28).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "\(row.name) 的模型"))
            } else {
                Color.clear.frame(width: Self.openWidth, height: 1)
            }
        }
    }

    @ViewBuilder private func cell(_ row: PiMatrix.Row, _ host: HostModel) -> some View {
        if matrix.isBusy(row, host) {
            ProgressView().controlSize(.small)
        } else if !matrix.available(host) {
            Text(verbatim: "–").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
        } else {
            let state = matrix.cell(row, host, hosts)
            Button { matrix.click(row, host, hosts) } label: {
                Image(systemName: symbol(state)).font(.system(size: 15)).foregroundStyle(Color(color(state)))
                    .frame(width: columnWidth, height: 28).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(help(state, row, host))
            .accessibilityLabel("\(row.name) \(host.name) \(help(state, row, host))")
        }
    }

    private func symbol(_ state: PiMatrix.Cell) -> String {
        switch state {
        case .absent: "circle"
        case .same: "checkmark.circle.fill"
        case .different: "exclamationmark.circle.fill"
        }
    }

    private func color(_ state: PiMatrix.Cell) -> PlatformColor {
        switch state {
        case .absent: Theme.t3
        case .same: Theme.t1
        case .different: Theme.warm
        }
    }

    private func help(_ state: PiMatrix.Cell, _ row: PiMatrix.Row, _ host: HostModel) -> String {
        let source = matrix.source(row, hosts)?.name ?? ""
        switch state {
        case .absent: return String(localized: "没有。点按从“\(source)”安装")
        case .same: return String(localized: "已有。点按移除")
        case .different: return String(localized: "和“\(source)”的不同。点按用它的覆盖")
        }
    }
}
