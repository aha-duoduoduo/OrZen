import AppKit
import OrZenKit
import SwiftUI

struct HarnessSetupRow: View {
    let agent: String
    let name: String
    let setup: AgentSetup?
    var nameWidth: CGFloat = 84

    var height: CGFloat = 30

    @State private var copied = false

    var body: some View {
        HStack(spacing: 12) {
            Image(nsImage: HarnessIcon.image(agent: agent, size: 18, color: Theme.t1))
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: name).font(.system(size: 13)).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                Text(setup?.missing == .signIn ? String(localized: "harness.setup.signIn", defaultValue: "登录") : String(localized: "安装"))
                    .font(.system(size: 11)).foregroundStyle(Color(Theme.t3))
                    .opacity(setup == nil ? 0 : 1)
            }
            .frame(width: nameWidth, alignment: .leading)
            ZStack(alignment: .trailing) {
                if let setup { command(setup).transition(.opacity) }
                Image(systemName: StepSymbols.copied)
                    .font(.system(size: 13, weight: .medium)).foregroundStyle(Color(Theme.t2))
                    .padding(.trailing, 10)
                    .opacity(setup == nil ? 1 : 0)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .frame(height: height)
        .animation(.easeOut(duration: 0.3), value: setup)
    }

    private func command(_ setup: AgentSetup) -> some View {
        let text = setup.missing == .program ? setup.install : setup.signIn ?? setup.install
        return HStack(spacing: 10) {
            // Whole: the longest, Antigravity's, is 58 characters, 382 points at this size (measured 2026-12-07).
            Text(verbatim: text)
                .font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Color(Theme.t1))
                .lineLimit(1).truncationMode(.head)
                .frame(maxWidth: .infinity, alignment: .leading)
                .help(text)
            Button {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
                copied = true
                Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    copied = false
                }
            } label: {
                Image(systemName: copied ? StepSymbols.copied : StepSymbols.copy)
                    .font(.system(size: 12)).foregroundStyle(Color(copied ? Theme.t1 : Theme.t3))
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("拷贝"))
        }
        .padding(.leading, 10).padding(.trailing, 4)
        .frame(height: height)
        .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color(Theme.code)))
        .id(text)
    }
}

struct HarnessSetupCard: View {
    var host: HostModel
    @State private var shown: [String] = []
    @State private var helpOpen = false

    var body: some View {
        let waiting = host.agents.filter { $0.setup != nil }.map(\.id)
        let ids = shown + waiting.filter { !shown.contains($0) }
        let agents = ids.compactMap { id in host.agents.first { $0.id == id } }
        Group {
            if !agents.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    SettingsGroupLabel(text: HarnessSetupHelp.title) {
                        HarnessSetupHelp.Button(open: $helpOpen)
                    }
                    HarnessSetupHelp.Words(open: helpOpen, alignment: .leading)
                        .padding(.horizontal, Theme.rowPad).padding(.top, helpOpen ? 6 : 0)
                }
                SettingsCard {
                    ForEach(Array(agents.enumerated()), id: \.element.id) { index, agent in
                        HarnessSetupRow(agent: agent.id, name: agent.name, setup: agent.setup)
                            .padding(.horizontal, Theme.rowPad).padding(.vertical, 10)
                            .frame(minHeight: Theme.settingsRow)
                            .overlay(alignment: .top) { if index > 0 { SettingsLine() } }
                    }
                }
            }
        }
        .onChange(of: ids, initial: true) { _, now in shown = now }
        .animation(HarnessSetupHelp.motion, value: helpOpen)
    }
}

enum HarnessSetupHelp {
    static let title = String(localized: "这些 Harness 需要安装和登录 CLI")
    static let motion = Animation.easeOut(duration: 0.2)

    struct Button: View {
        @Binding var open: Bool

        var body: some View {
            SwiftUI.Button { open.toggle() } label: {
                Image(systemName: StepSymbols.help)
                    .font(.system(size: 13)).foregroundStyle(Color(open ? Theme.t1 : Theme.t3))
                    .frame(width: 22, height: 22)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("说明"))
        }
    }

    /// Closed to no height rather than taken out, so it never shows over the rows coming up.
    struct Words: View {
        var open: Bool
        var alignment: TextAlignment

        var body: some View {
            Text("您似乎仅安装了这些 Harness 的 App，但 OrZen 需要连接它们的 CLI 工具")
                .font(.system(size: 12)).foregroundStyle(Color(Theme.t2))
                .multilineTextAlignment(alignment)
                .fixedSize(horizontal: false, vertical: true)
                .frame(height: open ? nil : 0, alignment: .top)
                .clipped()
                .opacity(open ? 1 : 0)
                .accessibilityHidden(!open)
        }
    }
}
