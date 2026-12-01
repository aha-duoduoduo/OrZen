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

    var body: some View {
        let chosen = host.newConversationDefaults.agents[agent.id] ?? .init()
        let modelId = chosen.model.flatMap { id in agent.models.contains { $0.id == id } ? id : nil }
        let efforts = agent.models.first { $0.id == (modelId ?? agent.defaultModel?.id) }?.efforts ?? []
        let hasModels = !agent.models.isEmpty
        SectionLabelText(text: agent.name)
        SettingsCard {
            if hasModels {
                SettingsRow(title: String(localized: "模型"), first: true) {
                    Picker("", selection: Binding(get: { modelId ?? "" }, set: { id in
                        host.changeNewConversationDefaults { $0.agents[agent.id, default: .init()].model = id.isEmpty ? nil : id }
                    })) {
                        // Unset, the agent's own default, by the name it goes by now.
                        Text(agent.defaultModel.map { String(localized: "\($0.displayName)（默认）") } ?? String(localized: "默认")).tag("")
                        ForEach(agent.models) { Text($0.displayName).tag($0.id) }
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
