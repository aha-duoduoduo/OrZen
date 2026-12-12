import OrZenKit
import SwiftUI

/// What has a new version, at the top of 设备与连接, where the sidebar's gear opens when something
/// does: the app itself (checked for and downloaded by `Updates`, put in place now, the app opening
/// again), each host whose Host runs another version than the one an update brings, and the agents
/// with a newer version. One button takes all of them when there is more than one.
struct UpdatesCard: View {
    var model: SettingsModel
    var versions: VersionsModel
    private var updates: Updates { Updates.shared }
    private var hosts: [HostModel] { model.app.hosts }

    /// Behind, or being brought up to date, or gone without word of its update: one that ends up
    /// to date leaves the list.
    private var hostRows: [HostModel] {
        let latest = model.app.latestHost
        return hosts.filter { $0.isBehind(latest) || ($0.update.map { !$0.isOver || $0.phase == .unconfirmed } ?? false) }
    }

    private func agentTargets(_ agent: String) -> [HostModel] {
        hosts.filter { versions.versions[$0.id]?[agent].map { $0.canAct && $0.version != nil } ?? false }
    }

    /// The agents with a newer version, in a line: “Codex 3 台 · Claude 1 台”.
    private var agentsLine: String {
        VersionsModel.agents.compactMap { agent, name in
            let count = agentTargets(agent).count
            return count > 0 ? String(localized: "updates.agent", defaultValue: "\(name) \(count) 台") : nil
        }.joined(separator: " · ")
    }

    private var updating: Bool {
        hosts.contains { $0.update.map { !$0.isOver } ?? false }
    }

    /// Every Host behind, the others first, as they fetch the new version from this Mac's Host
    /// and updating this one interrupts what runs here; and every agent with a newer version.
    private func updateAll() {
        let behind = model.app.hostsBehind
        Task {
            let others = behind.filter { $0.id != LocalHost.key }.compactMap { $0.updateHost() }
            for update in others { await update.value }
            behind.first { $0.id == LocalHost.key }?.updateHost()
        }
        for agent in VersionsModel.agents.map(\.id) {
            let targets = agentTargets(agent)
            if !targets.isEmpty { versions.install(agent, on: targets, hosts) }
        }
    }

    /// 检查更新: the app's feed, and each Host's source and the agents again.
    private func check() {
        updates.check()
        Task {
            for host in hosts { await host.refreshLatest() }
            await versions.load(hosts)
        }
    }

    var body: some View {
        let rows = hostRows, agents = agentsLine
        let behind = model.app.hostsBehind.count
        if updates.available || !rows.isEmpty || !agents.isEmpty {
            SettingsCard {
                if updates.available { appRow }
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, host in
                    hostRow(host, first: !updates.available && index == 0)
                }
                if !agents.isEmpty || behind > 1 {
                    let line = ([behind > 0 ? String(localized: "updates.host", defaultValue: "Host \(behind) 台") : nil, agents.isEmpty ? nil : agents] as [String?])
                        .compactMap { $0 }.joined(separator: " · ")
                    SettingsRow(title: String(localized: "有新版本"), detail: line, first: !updates.available && rows.isEmpty) {
                        CardButton(title: String(localized: "全部更新"), style: .soft, small: true, action: updateAll).disabled(updating)
                    }
                }
            }
        }
    }

    // MARK: The app

    private var appRow: some View {
        HStack(spacing: 12) {
            SettingsWords(title: "OrZen \(Updates.version)", detail: appDetail, detailColor: updates.isReady ? Theme.warm : Theme.t3)
            Spacer(minLength: 12)
            if case .checking = updates.state { ProgressView().controlSize(.mini) }
            if case .downloading = updates.state { ProgressView().controlSize(.mini) }
            if updates.isReady {
                CardButton(title: String(localized: "立即更新"), style: .solid, small: true) { updates.install() }
            } else {
                CardButton(title: String(localized: "检查更新"), style: .soft, small: true, action: check).disabled(busy)
            }
        }
        .padding(.horizontal, Theme.rowPad)
        .padding(.vertical, 10)
        .frame(minHeight: Theme.settingsRow)
        .animation(.easeOut(duration: 0.15), value: updates.state)
    }

    private var busy: Bool {
        switch updates.state {
        case .checking, .downloading: true
        default: false
        }
    }

    private var appDetail: String? {
        switch updates.state {
        case .idle: nil
        case .checking: String(localized: "正在检查…")
        case .current: String(localized: "已是最新")
        case .downloading(let version): String(localized: "正在下载 \(version)")
        case .ready(let version): String(localized: "\(version) 已下载")
        case .failed(let error): String(localized: "检查失败：\(error)")
        }
    }

    // MARK: The hosts

    private func hostRow(_ host: HostModel, first: Bool) -> some View {
        let waits = host.waitsForItsApp(model.app.latestHost)
        return VStack(alignment: .leading, spacing: 0) {
            SettingsRow(title: host.name, detail: waits ? String(localized: "需要在那台 Mac 上更新 OrZen") : String(localized: "Host 有新版本"), first: first) {
                if !waits, host.canUpdate, host.update.map(\.isOver) ?? true {
                    CardButton(title: String(localized: "更新"), style: .soft, small: true) { host.updateHost() }
                }
            }
            if !waits, let update = host.update { UpdateLine(update: update).padding(EdgeInsets(top: -4, leading: Theme.rowPad, bottom: 8, trailing: Theme.rowPad)) }
        }
    }
}
