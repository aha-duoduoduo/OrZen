import AppKit
import OrZenKit
import SwiftUI

/// The page: every MCP server and skill, by machine and Harness.
struct HarnessSection: View {
    var model: SettingsModel
    @State private var matrix = HarnessMatrix()
    @State private var filter = ""
    @State private var adding = false

    private static let groups: [(kind: String, title: String)] = [("mcp", "MCP"), ("skill", String(localized: "harness.skills", defaultValue: "Skill"))]
    private static let column: CGFloat = 30
    private static let machineGap: CGFloat = 8
    /// A machine with one Harness still has room for its name.
    private static let machineWidth: CGFloat = 44

    private var hosts: [HostModel] { model.app.hosts }

    private var shown: [HarnessMatrix.Row] {
        filter.isEmpty ? matrix.rows : matrix.rows.filter { $0.name.localizedCaseInsensitiveContains(filter) }
    }

    var body: some View {
        // Something to hang the loading on: an empty group never appears, so it would never load.
        // Again when a machine has a Harness installed or taken away.
        Color.clear.frame(height: 0).task(id: hosts.filter(\.isConnected).map { "\($0.id) \($0.installedAgents.map(\.id))" }) { await matrix.load(hosts) }
        HStack(spacing: 8) {
            TextField("", text: $filter).textFieldStyle(.plain).inputBox(String(localized: "筛选"), empty: filter.isEmpty).frame(width: 200)
            Spacer()
            CardButton(title: String(localized: "添加…"), style: .soft, small: true) { adding = true }
        }
        .padding(.horizontal, Theme.rowPad)
        if let error = matrix.error {
            Text(verbatim: error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).padding(.leading, 16)
        }
        ForEach(Self.groups, id: \.kind) { group in
            let rows = shown.filter { $0.kind == group.kind }
            if !rows.isEmpty {
                SectionLabelText(text: group.title)
                SettingsCard {
                    LazyVStack(spacing: 0, pinnedViews: [.sectionHeaders]) {
                        Section {
                            ForEach(rows) { row in
                                SettingsRow(title: row.name, detail: row.detail) { cells(row) }
                                    .help(row.description)
                            }
                        } header: { header }
                    }
                }
            }
        }
        if !matrix.loaded {
            SettingsPlaceholder(text: "", loading: true)
        } else if matrix.rows.isEmpty {
            SettingsPlaceholder(text: String(localized: "还没有 MCP 或 Skill，用“添加…”装到各台主机"))
        } else if shown.isEmpty {
            SettingsPlaceholder(text: String(localized: "没有找到“\(filter)”"))
        }
        if !shown.isEmpty {
            Text("已打开的对话要重新打开才会读到改动").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
                .padding(EdgeInsets(top: 10, leading: 16, bottom: 0, trailing: 0))
        }
        // Placed on a view that is always here: the groups come and go.
        Color.clear.frame(height: 0)
            .confirmationDialog(title(matrix.pending), isPresented: Binding(get: { matrix.pending != nil }, set: { if !$0 { matrix.pending = nil } }),
                                titleVisibility: .visible, presenting: matrix.pending) { pending in
                ForEach(pending.versions) { version in
                    Button(versionTitle(version, pending)) { matrix.install(pending, from: version, hosts) }
                }
                if pending.canRemove {
                    Button(String(localized: "移除"), role: .destructive) { matrix.remove(pending, hosts) }
                }
            }
            .sheet(isPresented: $adding) { AddHarnessItemSheet(matrix: matrix, hosts: hosts) }
    }

    private func title(_ pending: HarnessMatrix.Pending?) -> String {
        guard let pending else { return "" }
        let place = "\(pending.host.name) · \(pending.agent.name)"
        if pending.versions.isEmpty { return String(localized: "从 \(place) 移除“\(pending.row.name)”？") }
        return pending.canRemove
            ? String(localized: "\(place) 的“\(pending.row.name)”内容不同")
            : String(localized: "把哪一份“\(pending.row.name)”装到 \(place)？")
    }

    /// Where the copy is, and what tells it from the others.
    private func versionTitle(_ version: HarnessMatrix.Version, _ pending: HarnessMatrix.Pending) -> String {
        var parts = ["\(version.host.name) · \(version.agent.name)"]
        if let modified = version.item.modified, modified > 0 {
            parts.append(Date(timeIntervalSince1970: modified / 1000).formatted(date: .abbreviated, time: .omitted))
        }
        if let size = version.item.size { parts.append(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)) }
        if version.item.size == nil, !version.item.detail.isEmpty { parts.append(version.item.detail) }
        let named = parts.joined(separator: String(localized: "，"))
        return pending.canRemove ? String(localized: "用 \(named) 的覆盖") : named
    }

    private var header: some View {
        HStack(alignment: .bottom, spacing: Self.machineGap) {
            Spacer(minLength: 0)
            ForEach(hosts) { host in
                let agents = matrix.agents(host)
                VStack(spacing: 4) {
                    Text(verbatim: host.name).font(.orzenMeta).foregroundStyle(Color(matrix.available(host) ? Theme.t2 : Theme.t3))
                        .lineLimit(1).help(matrix.available(host) ? host.name : String(localized: "\(host.name)：连不上，或 Host 版本太旧"))
                    HStack(spacing: 0) {
                        ForEach(agents) { agent in
                            Image(nsImage: HarnessIcon.image(agent: agent.id, size: 13, color: Theme.t2))
                                .frame(width: Self.column, height: 16).help(agent.name)
                        }
                    }
                }
                .frame(width: machineWidth(agents.count))
            }
        }
        .padding(EdgeInsets(top: 10, leading: 16, bottom: 6, trailing: 16))
        .frame(maxWidth: .infinity)
        // Opaque, as it stays over the rows scrolling under it; neutral, as the cards are.
        .background(Color(Theme.float), in: Rectangle())
    }

    private func machineWidth(_ agents: Int) -> CGFloat {
        max(Self.machineWidth, CGFloat(agents) * Self.column)
    }

    private func cells(_ row: HarnessMatrix.Row) -> some View {
        HStack(spacing: Self.machineGap) {
            ForEach(hosts) { host in
                let agents = matrix.agents(host)
                HStack(spacing: 0) {
                    ForEach(agents) { agent in
                        cell(row, host, agent).frame(width: Self.column)
                    }
                }
                .frame(width: machineWidth(agents.count))
            }
        }
    }

    @ViewBuilder private func cell(_ row: HarnessMatrix.Row, _ host: HostModel, _ agent: HarnessConfigList.Agent) -> some View {
        if matrix.isBusy(row, host, agent) {
            ProgressView().controlSize(.small)
        } else {
            let state = matrix.cell(row, host, agent, hosts)
            let inert = matrix.isInert(row, host, agent, hosts)
            Button { matrix.click(row, host, agent, hosts) } label: {
                Image(systemName: symbol(state)).font(.system(size: 15)).foregroundStyle(Color(color(state)))
                    .opacity(state == .absent && inert ? 0.35 : 1)
                    .frame(width: Self.column, height: 28).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(inert)
            .help(help(state, row, host, agent))
            .accessibilityLabel("\(row.name) \(host.name) \(agent.name) \(help(state, row, host, agent))")
        }
    }

    private func symbol(_ state: HarnessMatrix.Cell) -> String {
        switch state {
        case .absent: "circle"
        case .same: "checkmark.circle.fill"
        case .disabled: "checkmark.circle"
        case .different: "exclamationmark.circle.fill"
        case .broken: "xmark.circle.fill"
        case .plugin: "puzzlepiece.fill"
        }
    }

    private func color(_ state: HarnessMatrix.Cell) -> PlatformColor {
        switch state {
        case .absent: Theme.t3
        case .same: Theme.t1
        case .disabled, .plugin: Theme.t2
        case .different: Theme.warm
        case .broken: Theme.fail
        }
    }

    private func help(_ state: HarnessMatrix.Cell, _ row: HarnessMatrix.Row, _ host: HostModel, _ agent: HarnessConfigList.Agent) -> String {
        let place = "\(host.name) · \(agent.name)"
        switch state {
        case .absent: return String(localized: "\(place)：没有。点按安装")
        case .same: return String(localized: "\(place)：已安装。点按移除")
        case .disabled: return String(localized: "\(place)：已安装，已停用。点按移除")
        case .different: return String(localized: "\(place)：内容不同。点按处理")
        case .broken: return String(localized: "\(place)：链接已失效。点按移除")
        case .plugin: return String(localized: "\(place)：来自插件，这里不能移除")
        }
    }
}

/// A new MCP server or skill: what it is, and which Harnesses get it.
private struct AddHarnessItemSheet: View {
    var matrix: HarnessMatrix
    var hosts: [HostModel]
    @Environment(\.dismiss) private var dismiss
    @State private var kind = "mcp"
    // MCP
    @State private var name = ""
    @State private var remote = false
    @State private var command = ""
    @State private var arguments = ""
    @State private var environment = ""
    @State private var address = ""
    @State private var headers = ""
    // Skill
    @State private var fromGit = false
    @State private var folder: URL?
    @State private var gitAddress = ""
    @State private var gitPath = ""

    @State private var picked: Set<HarnessMatrix.Place> = []
    @State private var saving = false
    @State private var error: String?

    private var places: [(HostModel, HarnessConfigList.Agent)] {
        hosts.flatMap { host in
            matrix.agents(host).filter { picked.contains(HarnessMatrix.Place(hostId: host.id, agent: $0.id)) }.map { (host, $0) }
        }
    }

    private var ready: Bool {
        guard !places.isEmpty else { return false }
        if kind == "mcp" { return !name.isEmpty && !(remote ? address : command).isEmpty }
        return fromGit ? !gitAddress.isEmpty : folder != nil
    }

    /// What installing would replace.
    private var replaces: Bool {
        let wanted = kind == "mcp" ? name : (fromGit ? "" : folder?.lastPathComponent ?? "")
        return !wanted.isEmpty && matrix.rows.contains { $0.kind == kind && $0.name == wanted }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("添加").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
                Spacer()
                CapsuleChoice(options: [.init(id: "mcp", title: "MCP"), .init(id: "skill", title: "Skill")], chosen: kind) { kind = $0 }
            }
            if kind == "mcp" { serverForm } else { skillForm }
            targets
            footer
        }
        .sheetSurface()
        .frame(width: 520)
    }

    private var serverForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("", text: $name).textFieldStyle(.plain).inputBox(String(localized: "名称"), empty: name.isEmpty)
            CapsuleChoice(options: [.init(id: false, title: String(localized: "harness.command", defaultValue: "命令")), .init(id: true, title: String(localized: "地址"))], chosen: remote, compact: true) { remote = $0 }
            if remote {
                TextField("", text: $address).textFieldStyle(.plain).inputBox("https://…", empty: address.isEmpty)
                lines($headers, String(localized: "请求头，每行一个 名字: 值"))
            } else {
                TextField("", text: $command).textFieldStyle(.plain).inputBox(String(localized: "harness.command", defaultValue: "命令"), empty: command.isEmpty)
                TextField("", text: $arguments).textFieldStyle(.plain).inputBox(String(localized: "参数，用空格分开"), empty: arguments.isEmpty)
                lines($environment, String(localized: "环境变量，每行一个 名字=值"))
            }
        }
    }

    private func lines(_ text: Binding<String>, _ placeholder: String) -> some View {
        TextEditor(text: text)
            .scrollContentBackground(.hidden).padding(.horizontal, -5)
            .font(.system(size: Theme.uiSize))
            .inputBox(placeholder, empty: text.wrappedValue.isEmpty, height: nil)
            .frame(height: 54)
    }

    private var skillForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            CapsuleChoice(options: [.init(id: false, title: String(localized: "这台 Mac 上的文件夹")), .init(id: true, title: "Git")], chosen: fromGit, compact: true) { fromGit = $0 }
            if fromGit {
                TextField("", text: $gitAddress).textFieldStyle(.plain).inputBox(String(localized: "Git 地址"), empty: gitAddress.isEmpty)
                TextField("", text: $gitPath).textFieldStyle(.plain).inputBox(String(localized: "仓库里的路径（只有一个 Skill 时不用写）"), empty: gitPath.isEmpty)
            } else {
                HStack(spacing: 8) {
                    Text(verbatim: folder?.path ?? "").font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1).truncationMode(.middle)
                    Spacer(minLength: 0)
                    CardButton(title: String(localized: "选择…"), style: .soft, small: true) { chooseFolder() }
                }
            }
        }
    }

    private func chooseFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        if panel.runModal() == .OK, let url = panel.url {
            if FileManager.default.fileExists(atPath: url.appendingPathComponent("SKILL.md").path) {
                folder = url
                error = nil
            } else {
                error = String(localized: "这个文件夹里没有 SKILL.md")
            }
        }
    }

    private var targets: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("装到").font(.system(size: Theme.metaSize, weight: .semibold)).foregroundStyle(Color(Theme.t3))
            VStack(spacing: 0) {
                ForEach(hosts.filter { !matrix.agents($0).isEmpty }) { host in
                    HStack(spacing: 14) {
                        Text(verbatim: host.name).font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                        Spacer(minLength: 8)
                        ForEach(matrix.agents(host)) { agent in target(host, agent) }
                    }
                    .padding(.horizontal, 12).frame(height: 32)
                }
            }
            .padding(.vertical, 4)
            .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }

    private func target(_ host: HostModel, _ agent: HarnessConfigList.Agent) -> some View {
        let place = HarnessMatrix.Place(hostId: host.id, agent: agent.id)
        let on = picked.contains(place)
        return Button {
            if on { picked.remove(place) } else { picked.insert(place) }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: on ? "checkmark.square.fill" : "square").font(.system(size: 13)).foregroundStyle(Color(on ? Theme.t1 : Theme.t3))
                Text(verbatim: agent.name).font(.orzenMeta).foregroundStyle(Color(on ? Theme.t1 : Theme.t2))
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(host.name) \(agent.name)")
    }

    private var footer: some View {
        HStack(spacing: 8) {
            if let error {
                Text(verbatim: error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).lineLimit(3)
            } else if replaces {
                Text("已有同名的，会被覆盖").font(.orzenMeta).foregroundStyle(Color(Theme.warm))
            }
            Spacer()
            CardButton(title: String(localized: "取消"), style: .soft, shortcut: .cancelAction) { dismiss() }
            CardButton(title: saving ? String(localized: "正在安装…") : String(localized: "安装"), style: .solid, shortcut: .defaultAction) { install() }
                .disabled(!ready || saving)
        }
    }

    private func install() {
        saving = true
        error = nil
        Task {
            defer { saving = false }
            let failed: String? = if kind == "mcp" {
                await matrix.addServer(name: name, server: server, to: places, hosts)
            } else if fromGit {
                await matrix.addSkill(url: gitAddress, path: gitPath, to: places, hosts)
            } else if let folder {
                await matrix.addSkill(folder: folder, to: places, hosts)
            } else {
                nil
            }
            if let failed { error = failed } else { dismiss() }
        }
    }

    private var server: [String: JSONValue] {
        if remote {
            let fields = Self.pairs(headers, separator: ":")
            return ["url": .string(address)].merging(fields.isEmpty ? [:] : ["headers": .object(fields)]) { $1 }
        }
        let args = arguments.split(whereSeparator: \.isWhitespace).map { JSONValue.string(String($0)) }
        let values = Self.pairs(environment, separator: "=")
        return ["command": .string(command), "args": .array(args)].merging(values.isEmpty ? [:] : ["env": .object(values)]) { $1 }
    }

    private static func pairs(_ text: String, separator: Character) -> [String: JSONValue] {
        var result: [String: JSONValue] = [:]
        for line in text.split(whereSeparator: \.isNewline) {
            guard let index = line.firstIndex(of: separator) else { continue }
            result[line[..<index].trimmingCharacters(in: .whitespaces)] = .string(line[line.index(after: index)...].trimmingCharacters(in: .whitespaces))
        }
        return result
    }
}
