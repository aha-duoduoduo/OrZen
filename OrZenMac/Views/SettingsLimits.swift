import OrZenKit
import SwiftUI

/// The agents' account limits, one account once whatever machines report it (the latest report,
/// as the phone has them), each in a card of its own under its name, in the order the usage rings
/// are arranged in: each window and what is left of it, the extra usage and credits past them, and
/// the resets the account was given: how many, opened to each one, when it runs out and 使用;
/// Claude's asked again with 查询. The machine that reported an account acts for it.
struct LimitsSection: View {
    var hosts: [HostModel]
    @State private var actions = LimitsActions()

    var body: some View {
        let accounts = LimitsAccount.all(hosts)
        if !accounts.isEmpty {
            Group {
                ForEach(accounts) { account in
                    SectionLabelText(text: account.name)
                    SettingsCard { rows(account) }
                }
            }
            .alert(actions.confirming?.title ?? "", isPresented: Binding(get: { actions.confirming != nil }, set: { if !$0 { actions.confirming = nil } }),
                   presenting: actions.confirming) { pending in
                Button(String(localized: "使用")) { actions.use(pending) }
                Button(String(localized: "取消"), role: .cancel) {}
            } message: { pending in
                Text(pending.restores)
            }
            .alert(actions.notice ?? "", isPresented: Binding(get: { actions.notice != nil }, set: { if !$0 { actions.notice = nil } })) {}
        }
    }

    @ViewBuilder private func rows(_ account: LimitsAccount) -> some View {
        let agent = account.agent
        let limits = account.limits
        let host = account.host
        ForEach(limits.windows ?? []) { window in
            SettingsRow(title: window.displayLabel, detail: TimeText.reset(window.resetsAt).map { String(localized: "\($0) 恢复") },
                        first: window.id == limits.windows?.first?.id) {
                HStack(spacing: 10) {
                    // What is left, as the rings show it. Used up, the agent cannot run: the
                    // failure's color. Amber stays for what waits for you.
                    let left = window.leftPercent
                    ShareBar(fraction: left / 100, color: left <= 0 ? Theme.fail : Theme.t2)
                    Text("剩余 \(UsageRings.percentText(left))").font(.orzenMeta).monospacedDigit()
                        .foregroundStyle(Color(left <= 0 ? Theme.fail : left <= 10 ? Theme.t1 : Theme.t2))
                        .frame(width: 64, alignment: .trailing)
                }
            }
        }
        if let extra = limits.extraUsage {
            SettingsRow(title: String(localized: "额外用量"),
                        detail: extra.limit.map { String(localized: "本月上限 \(extra.text($0))") } ?? String(localized: "本月不设上限")) {
                figure(extra.text(extra.used))
            }
        }
        if let credits = limits.credits {
            SettingsRow(title: String(localized: "积分")) { figure(credits.text) }
        }
        if limits.resetCount > 0 || limits.resetsQuery != nil {
            let opened = actions.opened.contains(account.id)
            // Opened, its resets fade in as one block below it, as a machine's details do.
            VStack(spacing: 0) {
                Button {
                    withAnimation(.easeOut(duration: 0.18)) {
                        if opened { actions.opened.remove(account.id) } else { actions.opened.insert(account.id) }
                    }
                } label: {
                    SettingsRow(title: String(localized: "重置")) {
                        HStack(spacing: 8) {
                            figure(String(localized: "可用 \(limits.resetCount) 次"))
                            SettingsChevron(open: opened)
                        }
                    }
                    .contentShape(Rectangle())
                    .settingsHover()
                }
                .buttonStyle(.plain)
                if opened { VStack(spacing: 0) { resets(agent, limits, host) }.transition(.opacity) }
            }
        }
    }

    /// Each reset by itself, when it runs out and 使用; then when Claude's were last asked, and 查询.
    @ViewBuilder private func resets(_ agent: String, _ limits: AgentLimits, _ host: HostModel) -> some View {
        ForEach(limits.resets ?? []) { reset in
            SettingsRow(title: reset.label ?? String(localized: "重置"), detail: reset.expiry) {
                if actions.isUsing(reset) {
                    ProgressView().controlSize(.small).frame(height: 24)
                } else {
                    CardButton(title: String(localized: "使用"), style: .soft, small: true) {
                        actions.confirming = LimitsActions.Pending(host: host, agent: agent, reset: reset, restores: limits.restores(reset))
                    }
                    .disabled(actions.busy != nil)
                }
            }
            .padding(.leading, 16)
        }
        if let query = limits.resetsQuery {
            SettingsRow(title: String(localized: "上次查询"), detail: query.when) {
                if actions.isQuerying(agent) {
                    ProgressView().controlSize(.small).frame(height: 24)
                } else {
                    CardButton(title: String(localized: "查询"), style: .soft, small: true) { actions.query(host, agent: agent) }
                        .disabled(actions.busy != nil)
                }
            }
            .padding(.leading, 16)
        }
    }

    private func figure(_ text: String) -> some View {
        Text(verbatim: text).font(.system(size: Theme.uiSize).monospacedDigit()).foregroundStyle(Color(Theme.t1))
    }
}
