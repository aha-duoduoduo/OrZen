import AppKit
import CoreImage.CIFilterBuiltins
import OrZenKit
import SwiftUI

/// The owner's devices (设备与连接): adding a host and adding a client side by side; then the hosts, each a card with its state and the route
/// in use, all closed at first; opened, its versions (the Host's and the agents' installed there,
/// each brought up to date here), how it is reached, and renaming and removing it. What has a new
/// version is said once, over them, with one button for all of it. Then the clients, each once
/// whichever host told of it, this Mac not among them.
struct MachinesSection: View {
    var model: SettingsModel
    @State private var versions = VersionsModel()
    @State private var opened: Set<String> = []
    @State private var adding = false
    @State private var renaming: HostModel?
    @State private var removing: HostModel?
    @State private var invitingInline = false

    private var hosts: [HostModel] { model.app.hosts }

    /// Every host's Host, the others first, as they fetch the new version from this Mac's Host
    /// and updating this one interrupts what runs here; and every agent with a newer version.
    private func updateAll() {
        let outdated = hosts.filter(\.canUpdate)
        Task {
            let others = outdated.filter { $0.id != LocalHost.key }.compactMap { $0.updateHost() }
            for update in others { await update.value }
            outdated.first { $0.id == LocalHost.key }?.updateHost()
        }
        for agent in VersionsModel.agents.map(\.id) {
            let targets = hosts.filter { versions.versions[$0.id]?[agent].map { $0.canAct && $0.version != nil } ?? false }
            if !targets.isEmpty { versions.install(agent, on: targets, hosts) }
        }
    }

    /// What has a new version, in a line: “Host 2 台 · Codex 3 台”.
    private var outdated: String {
        var parts: [String] = []
        let hostCount = hosts.filter(\.canUpdate).count
        if hostCount > 0 { parts.append(String(localized: "updates.host", defaultValue: "Host \(hostCount) 台")) }
        for (agent, name) in VersionsModel.agents {
            let count = hosts.filter { versions.versions[$0.id]?[agent].map { $0.canAct && $0.version != nil } ?? false }.count
            if count > 0 { parts.append(String(localized: "updates.agent", defaultValue: "\(name) \(count) 台")) }
        }
        return parts.joined(separator: " · ")
    }

    private var updating: Bool {
        hosts.contains { $0.update.map { !$0.isOver } ?? false }
    }

    var body: some View {
        let news = outdated
        // The owner's clients come in by invitations alone (docs/connection.md).
        SettingsCard {
            SettingsRow(title: String(localized: "添加主机"), detail: String(localized: "新服务器的安装命令，或已装好的主机"), first: true) {
                CardButton(title: String(localized: "添加…"), style: .soft, small: true) { adding = true }
            }
            // Opened, the invitation says what it is itself.
            SettingsRow(title: String(localized: "添加客户端"), detail: invitingInline ? nil : String(localized: "手机、iPad 或另一台 Mac 扫码加入")) {
                CardButton(title: invitingInline ? String(localized: "收起") : String(localized: "邀请"), style: .soft, small: true) {
                    withAnimation(.easeInOut(duration: 0.25)) { invitingInline.toggle() }
                }
                .disabled(Owner.key == nil && InvitationState.sample == nil)
            }
            if invitingInline { InviteInline(app: model.app).transition(.opacity) }
        }
        SectionLabelText(text: String(localized: "主机"))
        if !news.isEmpty {
            SettingsCard {
                SettingsRow(title: String(localized: "有新版本"), detail: news, first: true) {
                    CardButton(title: String(localized: "全部更新"), style: .soft, small: true, action: updateAll).disabled(updating)
                }
            }
        }
        ForEach(hosts) { host in
            SettingsCard {
                MachineRow(model: model, host: host, versions: versions, opened: opened.contains(host.id)) {
                    withAnimation(.easeOut(duration: 0.18)) {
                        if opened.contains(host.id) { opened.remove(host.id) } else { opened.insert(host.id) }
                    }
                } rename: { renaming = host } remove: { removing = host }
            }
        }
        SectionLabelText(text: String(localized: "客户端"))
        ClientsCard(model: model)
            .task(id: hosts.filter(\.isConnected).map(\.id)) { await versions.load(hosts) }
            .sheet(isPresented: $adding) { AddMachineSheet(model: model) }
            .sheet(item: $renaming) { host in RenameMachineSheet(model: model, host: host) }
            .confirmationDialog(removing.map { String(localized: "移除“\($0.name)”？") } ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })) {
                Button("移除", role: .destructive) {
                    if let removing { Task { await model.app.removeHost(removing.id) } }
                    removing = nil
                }
            } message: {
                Text("它会退出你的设备，所有客户端上都不再显示。那台主机上的对话不受影响。")
            }
    }
}

/// The owner's clients, each once whichever host told of it, the latest it was seen: this Mac is
/// not among them. One taken out can no longer reach the hosts, and comes back by an invitation.
private struct ClientsCard: View {
    var model: SettingsModel
    @State private var hovered: String?
    @State private var removing: DeviceInfo?

    private var clients: [DeviceInfo] {
        var seen: [String: DeviceInfo] = [:]
        for device in model.devices.values.joined() where device.id != Owner.deviceId {
            if let known = seen[device.id], (known.lastSeenAt ?? "") >= (device.lastSeenAt ?? "") { continue }
            seen[device.id] = device
        }
        return seen.values.sorted { ($0.lastSeenAt ?? "") > ($1.lastSeenAt ?? "") }
    }

    var body: some View {
        let clients = clients
        SettingsCard {
            if clients.isEmpty {
                SettingsRow(title: String(localized: "还没有别的客户端"), first: true)
            }
            ForEach(Array(clients.enumerated()), id: \.element.id) { index, client in
                HStack(spacing: 10) {
                    Image(systemName: client.symbol)
                        .font(.system(size: Theme.symbolBeside)).foregroundStyle(Color(Theme.t3)).frame(width: 14)
                    SettingsWords(title: client.name, detail: client.lastSeenAt.map { TimeText.ago($0) })
                    Spacer(minLength: 12)
                    if model.canRevoke {
                        Button(String(localized: "移除…")) { removing = client }
                            .buttonStyle(.plain).font(.orzenMeta).foregroundStyle(Color(Theme.fail))
                            .opacity(hovered == client.id ? 1 : 0)
                    }
                }
                .padding(.horizontal, Theme.rowPad)
                .padding(.vertical, 10)
                .frame(minHeight: Theme.settingsRow)
                .overlay(alignment: .top) { if index > 0 { SettingsLine() } }
                .contentShape(Rectangle())
                .onHover { hovered = $0 ? client.id : (hovered == client.id ? nil : hovered) }
                .animation(.easeOut(duration: 0.12), value: hovered)
                .accessibilityElement(children: .combine)
                .accessibilityActions { if model.canRevoke { Button("移除…") { removing = client } } }
            }
        }
        .confirmationDialog(removing.map { String(localized: "移除“\($0.name)”？") } ?? "", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })) {
            Button("移除", role: .destructive) {
                if let removing { model.revoke(removing) }
                removing = nil
            }
        } message: {
            Text("它再也连不上你的主机，要重新邀请才能加入。")
        }
    }
}

/// Where an update of the machine's Host stands, or how it ended.
private struct UpdateLine: View {
    var update: HostUpdate

    var body: some View {
        HStack(spacing: 8) {
            if !update.isOver { ProgressView().controlSize(.mini) }
            Text(text).font(.orzenMeta).foregroundStyle(Color(color)).lineLimit(2)
        }
        .animation(.easeOut(duration: 0.15), value: update)
    }

    private var text: String {
        switch update.phase {
        case .staging(let step): step.map { String(localized: "正在准备新版本：\($0)") } ?? String(localized: "正在准备新版本")
        case .switching: String(localized: "正在切换到新版本…")
        case .done(let outcome) where outcome.result == "committed" && outcome.hot == true: String(localized: "已更新到 \(outcome.to)，只换了扩展，没有重启")
        case .done(let outcome) where outcome.result == "committed": String(localized: "已更新到 \(outcome.to)")
        case .done(let outcome) where outcome.result == "rolled-back":
            String(localized: "新版本没能启动，已回到 \(outcome.from)：\(outcome.reason ?? "")")
        case .done(let outcome): String(localized: "没有更新：\(outcome.reason ?? "")")
        case .failed(let error): String(localized: "更新失败：\(error)")
        }
    }

    private var color: NSColor {
        switch update.phase {
        case .done(let outcome) where outcome.result == "committed": Theme.t2
        case .done, .failed: Theme.fail
        case .staging, .switching: Theme.t3
        }
    }
}

private struct MachineRow: View {
    var model: SettingsModel
    var host: HostModel
    var versions: VersionsModel
    var opened: Bool
    var toggle: () -> Void
    var rename: () -> Void
    var remove: () -> Void
    @State private var hovered: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: toggle) {
                HStack(spacing: 10) {
                    MachineDot(state: host.state)
                    SettingsWords(title: host.name, detail: detail, detailColor: host.needsUpdate ? Theme.warm : Theme.t3)
                    Spacer(minLength: 12)
                    // Answering, the dot says so; anything else in words.
                    if !host.isConnected {
                        Text(stateText).font(.orzenMeta).foregroundStyle(Color(failed ? Theme.fail : Theme.t3)).lineLimit(1)
                    }
                    SettingsChevron(open: opened)
                }
                .padding(.horizontal, Theme.rowPad)
                .padding(.vertical, 10)
                .frame(minHeight: Theme.settingsRow)
                .contentShape(Rectangle())
                .settingsHover()
            }
            .buttonStyle(.plain)
            .accessibilityValue(stateText)
            if opened { details.transition(.opacity) }
        }
    }

    /// In from the dot, on the name's edge.
    private static let indent: CGFloat = 17

    @ViewBuilder private var details: some View {
        SettingsOpened(indent: Self.indent) {
            SettingsSubLabel(text: String(localized: "版本"))
            hostVersion
            agentVersions
            TunnelRows(host: host, hasRoutes: !(model.app.machines.first { $0.id == host.id }?.routes.isEmpty ?? true)) { routes }
            // Things to do read as buttons, not as more of the details above them; removing, in
            // red at the far end, apart from the rest. This Mac is renamed as the others are, and
            // not removed.
            let removable = host.id != LocalHost.key
            if host.canRename || removable {
                HStack(spacing: 8) {
                    if host.canRename { CardButton(title: String(localized: "重命名…"), style: .soft, small: true, action: rename) }
                    Spacer(minLength: 8)
                    if removable { CardButton(title: String(localized: "移除…"), style: .danger, small: true, action: remove) }
                }
                .padding(EdgeInsets(top: 10, leading: Theme.rowPad, bottom: 2, trailing: Theme.rowPad))
            }
        }
    }

    // MARK: Versions

    private var hostVersion: some View {
        VStack(alignment: .leading, spacing: 0) {
            SettingsRow(title: "Host", first: true) {
                if let version = host.connection.hello?.host.version { versionText(version) }
                if host.canUpdate, host.update.map(\.isOver) ?? true {
                    CardButton(title: String(localized: "更新"), style: .soft, small: true) { host.updateHost() }
                }
            }
            if let update = host.update { UpdateLine(update: update).padding(EdgeInsets(top: -4, leading: Theme.rowPad, bottom: 8, trailing: Theme.rowPad)) }
        }
    }

    /// The agents installed on this machine, each by its version: Claude Code only on this Mac,
    /// as the others do not have it.
    @ViewBuilder private var agentVersions: some View {
        let mine = versions.versions[host.id]
        ForEach(VersionsModel.agents, id: \.id) { agent, name in
            if let version = mine?[agent], version.version != nil {
                SettingsRow(title: name, detail: note(version)) {
                    if let current = version.version { versionText(current) }
                    if version.state == "installing" {
                        ProgressView().controlSize(.small).frame(height: 24)
                    } else if version.canAct, let latest = version.latest {
                        CardButton(title: String(localized: "更新到 \(latest)"), style: .soft, small: true) { versions.install(agent, on: [host], model.app.hosts) }
                    }
                }
            }
        }
        if host.isConnected, versions.asked.contains(host.id), mine == nil {
            SettingsRow(title: String(localized: "Agent"), detail: String(localized: "这台主机的 Host 版本太旧，更新后才能看到 Agent 的版本"))
        }
    }

    private func versionText(_ text: String) -> some View {
        Text(verbatim: text).font(.orzenMeta).monospacedDigit().foregroundStyle(Color(Theme.t2))
    }

    private func note(_ version: AgentVersion) -> String? {
        if version.state == "failed", let error = version.error { return error }
        guard let current = version.version else { return nil }
        if !version.checked { return String(localized: "检查不到新版本") }
        if let latest = version.latest, latest != current, !version.runnable { return String(localized: "\(latest) 需要更新的 Node") }
        return nil
    }

    // MARK: Connection

    /// The routes, tried in this order: the one in use marked; any can go first, or go, from the
    /// pointer over it. Another route is added by adding the machine again by it.
    @ViewBuilder private var routes: some View {
        if let record = model.app.machines.first(where: { $0.id == host.id }) {
            let inUse = host.isConnected ? host.connection.url : nil
            ForEach(Array(record.routes.enumerated()), id: \.element) { index, route in
                let used = Route.url(route) == inUse
                let tunnel = used && HostConnection.isTunnel(inUse ?? URL(fileURLWithPath: "/"))
                SettingsRow(title: Route.url(route).map(Route.label) ?? route,
                            detail: used ? (tunnel ? host.routeLabel : String(localized: "正在使用")) : nil, first: index == 0) {
                    if record.routes.count > 1 {
                        HStack(spacing: 12) {
                            if index > 0 { linkButton(String(localized: "设为首选")) { model.app.setRoutes(host.id, [route] + record.routes.filter { $0 != route }) } }
                            linkButton(String(localized: "移除"), color: Theme.fail) { model.app.setRoutes(host.id, record.routes.filter { $0 != route }) }
                        }
                        .opacity(hovered == route ? 1 : 0)
                    }
                }
                .contentShape(Rectangle())
                .onHover { hovered = $0 ? route : (hovered == route ? nil : hovered) }
                .animation(.easeOut(duration: 0.12), value: hovered)
                .accessibilityElement(children: .combine)
                .accessibilityActions {
                    if record.routes.count > 1 {
                        if index > 0 { Button("设为首选") { model.app.setRoutes(host.id, [route] + record.routes.filter { $0 != route }) } }
                        Button("移除") { model.app.setRoutes(host.id, record.routes.filter { $0 != route }) }
                    }
                }
            }
        }
    }

    /// A light action at a row's end, in words.
    private func linkButton(_ title: String, color: NSColor = Theme.t2, action: @escaping () -> Void) -> some View {
        Button(title, action: action).buttonStyle(.plain).font(.orzenMeta).foregroundStyle(Color(color))
    }

    /// The route in use, or that it is this Mac, and whether the Host needs an update to work with
    /// this app.
    private var detail: String {
        var parts = [host.id == LocalHost.key ? String(localized: "这台 Mac") : host.routeLabel]
        if host.needsUpdate { parts.append(String(localized: "需要更新")) }
        return parts.joined(separator: " · ")
    }

    private var failed: Bool { if case .failed = host.state { true } else { false } }

    private var stateText: String {
        switch host.state {
        case .idle: String(localized: "未连接")
        case .connecting: String(localized: "正在连接")
        case .connected: String(localized: "已连接")
        case .failed(let reason): reason
        }
    }
}

/// How the machine itself is reached from outside, as its tunnel extension keeps it: whether at
/// all, by its own relay, by the relay alone. Read from the machine when it is opened.
private struct TunnelRows<Routes: View>: View {
    var host: HostModel
    /// The routes come first, under the part's name, which shows only when there is something.
    var hasRoutes: Bool
    @ViewBuilder var routes: Routes
    @State private var tunnel: ExtensionInfo?

    var body: some View {
        Group {
            if hasRoutes || tunnel != nil { SettingsSubLabel(text: String(localized: "连接")) }
            routes
            if let tunnel {
                if tunnel.enabled {
                    ForEach(tunnel.settings) { setting in
                        SettingsRow(title: setting.label, detail: setting.type == "boolean" ? setting.description : nil) {
                            SettingField(setting: setting) { save(setting.key, $0) }
                        }
                    }
                } else {
                    SettingsRow(title: String(localized: "从外面连到这台主机"), detail: String(localized: "不用账号、VPN 或开放端口")) {
                        Toggle("", isOn: Binding(get: { false }, set: { if $0 { enable() } })).toggleStyle(.switch).labelsHidden()
                    }
                }
            }
        }
        .task(id: host.isConnected) { await load() }
    }

    private func load() async {
        guard host.isConnected, let list: ExtensionsList = try? await host.request("extensions.list") else { return }
        tunnel = list.extensions.first { $0.name == "tunnel" }
    }

    private func save(_ key: String, _ value: JSONValue) {
        Task {
            let _: JSONValue? = try? await host.request("extensions.configure", ["name": .string("tunnel"), "values": .object([key: value])])
            await load()
        }
    }

    private func enable() {
        Task {
            let _: JSONValue? = try? await host.request("extensions.enable", ["name": .string("tunnel")])
            await load()
        }
    }
}
