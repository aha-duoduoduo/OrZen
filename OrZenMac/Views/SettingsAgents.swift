import OrZenKit
import SwiftUI

/// The machine's agents (the Harness page): what a new conversation starts with (the agent, and
/// each agent's model and reasoning effort, kept by the Host for every device: the Mac's and the
/// phone's new pages start from them), then each agent's sign-in, permission and how it runs
/// there; under Pi, its providers and extensions across the machines.
struct AgentsSection: View {
    var model: SettingsModel

    var body: some View {
        if let host = model.host {
            let agents = host.agents.filter(\.available)
            let defaults = host.newConversationDefaults
            HarnessSetupCard(host: host)
            SectionLabelText(text: String(localized: "新对话"))
            SettingsCard {
                SettingsRow(title: String(localized: "默认 Agent"), first: true) {
                    Picker("", selection: Binding(get: { defaults.agent.flatMap { id in agents.contains { $0.id == id } ? id : nil } ?? "" },
                                                  set: { id in host.changeNewConversationDefaults { $0.agent = id.isEmpty ? nil : id } })) {
                        Text("上次用的").tag("")
                        ForEach(agents) { Text($0.name).tag($0.id) }
                    }
                    .settingsMenu()
                }
            }
            // Only when there is a choice: one installed Harness is always the one shown.
            if host.installedAgents.count > 1 {
                ComposerHarnessesCard(host: host)
            }
            ForEach(agents.filter { !$0.models.isEmpty || $0.login != nil || !($0.options ?? []).isEmpty }) { agent in
                AgentCard(model: model, host: host, agent: agent)
                if agent.id == "pi" { PiTables(model: model) }
            }
        }
    }
}

/// One agent on the machine: the model and effort its new conversations start with, its sign-in,
/// then its options as its adapter lets the user set them, such as the permission new
/// conversations start in.
private struct AgentCard: View {
    var model: SettingsModel
    var host: HostModel
    var agent: AgentInfo
    @State private var choosing = false

    /// Every machine that has this agent, the page's first.
    private var targets: [HostModel] {
        let having = model.app.hosts.filter { $0.isConnected && $0.agent(agent.id)?.capabilities?.modelChoice == true }
        return having.filter { $0.id == host.id } + having.filter { $0.id != host.id }
    }

    var body: some View {
        let chosen = host.newConversationDefaults.agents[agent.id] ?? .init()
        let modelId = agent.listed(chosen.model)
        let efforts = agent.model(modelId ?? agent.defaultModel?.id)?.efforts ?? []
        let hasModels = !agent.models.isEmpty
        // One chosen before it was left out of the list still shows as what is chosen.
        let options = agent.models + (agent.hiddenModels?.filter { $0.id == modelId } ?? [])
        SectionLabelText(text: agent.name)
        SettingsCard {
            if hasModels {
                SettingsRow(title: String(localized: "模型"), first: true) {
                    Picker("", selection: Binding(get: { modelId ?? "" }, set: { id in
                        host.changeNewConversationDefaults { $0.agents[agent.id, default: .init()].model = id.isEmpty ? nil : id }
                    })) {
                        // Unset, the agent's own default, by the name it goes by now.
                        Text(agent.defaultModel.map { String(localized: "\($0.displayName)（默认）") } ?? String(localized: "默认")).tag("")
                        ForEach(options) { Text($0.displayName).tag($0.id) }
                    }
                    .settingsMenu()
                }
                if !efforts.isEmpty {
                    SettingsRow(title: String(localized: "思考强度")) {
                        Picker("", selection: Binding(get: { chosen.effort.flatMap { efforts.contains($0) ? $0 : nil } ?? "" }, set: { effort in
                            host.changeNewConversationDefaults { $0.agents[agent.id, default: .init()].effort = effort.isEmpty ? nil : effort }
                        })) {
                            Text("默认").tag("")
                            ForEach(efforts, id: \.self) { Text(ComposerSettings.effortName($0)).tag($0) }
                        }
                        .settingsMenu()
                    }
                }
            }
            if agent.capabilities?.modelChoice == true && host.offers("agents.models") {
                Button { choosing = true } label: {
                    SettingsRow(title: String(localized: "模型列表"), first: !hasModels) {
                        Text(verbatim: "\(agent.models.count) / \(agent.models.count + (agent.hiddenModels?.count ?? 0))")
                            .font(.system(size: Theme.metaSize).monospacedDigit()).foregroundStyle(Color(Theme.t3))
                        SettingsChevron()
                    }
                    .contentShape(Rectangle())
                    .settingsHover()
                }
                .buttonStyle(.plain)
                .disabled(!hasModels)
            }
            if let login = agent.login {
                SettingsRow(title: String(localized: "登录"), detail: Self.detail(login), first: !hasModels) {
                    if model.isSigningIn(agent) {
                        ProgressView().controlSize(.small)
                    } else {
                        CardButton(title: login.signedIn ? String(localized: "重新登录") : String(localized: "登录"), style: .soft, small: true) { model.signIn(agent: agent) }
                    }
                }
            }
            ForEach(Array((agent.options ?? []).enumerated()), id: \.element.id) { index, option in
                SettingsRow(title: option.label, detail: option.description, first: index == 0 && !hasModels && agent.login == nil) {
                    SettingField(setting: option) { model.configure(agent: agent.id, option.key, $0) }
                }
            }
        }
        .sheet(isPresented: $choosing) { ModelChoiceSheet(agent: agent, targets: targets) }
    }

    /// Who is signed in and until when: Claude Code's claude.ai sign-in ends some 30 days after it is made.
    static func detail(_ login: AgentLogin) -> String {
        guard login.signedIn else { return String(localized: "没有登录") }
        let account = login.account ?? ""
        guard let ends = TimeText.date(login.expiresAt) else { return account }
        let when = ends <= .now ? String(localized: "已经过期") : String(localized: "\(TimeText.reset(ends)) 到期")
        return account.isEmpty ? when : "\(account) · \(when)"
    }
}

/// Which harnesses show in the composer's picker on this machine, at most four.
private struct ComposerHarnessesCard: View {
    var host: HostModel

    var body: some View {
        let shown = Set(host.composerAgents.map(\.id))
        let full = shown.count >= ComposerHarnesses.limit
        let sole = shown.count <= 1
        SettingsGroupLabel(text: String(localized: "输入框的 Harness")) {
            Text(verbatim: "\(shown.count) / \(ComposerHarnesses.limit)")
                .font(.system(size: Theme.metaSize).monospacedDigit())
                .foregroundStyle(Color(Theme.t3))
        }
        SettingsCard {
            ForEach(Array(host.installedAgents.enumerated()), id: \.element.id) { index, agent in
                let on = shown.contains(agent.id)
                let locked = on ? sole : full
                let muted = !on && full
                let detail = agent.available ? nil : (agent.reason ?? String(localized: "当前不可用"))
                HStack(spacing: 10) {
                    Image(nsImage: HarnessIcon.image(agent: agent.id, size: 14, color: .black))
                        .renderingMode(.template)
                        .foregroundStyle(Color(on ? Theme.t1 : Theme.t3))
                        .frame(width: 16)
                        .opacity(muted ? 0.5 : 1)
                    SettingsWords(title: agent.name, detail: detail)
                        .opacity(muted ? 0.5 : 1)
                    Spacer(minLength: 12)
                    Toggle("", isOn: Binding(get: { on }, set: { next in
                        if let updated = ComposerHarnesses.toggled(agent.id, on: next, in: host.installedAgents, chosen: host.composerHarnesses) {
                            host.setComposerHarnesses(updated)
                        }
                    }))
                    .toggleStyle(.switch).labelsHidden()
                    .accessibilityLabel(Text(verbatim: agent.name))
                    .disabled(locked)
                }
                .padding(.horizontal, Theme.rowPad)
                .padding(.vertical, 10)
                .frame(minHeight: Theme.settingsRow)
                .overlay(alignment: .top) { if index > 0 { SettingsLine(inset: Theme.rowPad + 26) } }
            }
        }
    }
}
