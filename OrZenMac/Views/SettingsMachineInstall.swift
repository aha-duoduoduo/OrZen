import AppKit
import OrZenKit
import SwiftUI

/// Adding a new Linux machine: the command to paste there, made as the sheet opens, then the wait
/// for it to report back, after which the machine is added and enrolled and the sheet closes
/// (`MachineInstall.swift`). The name, which few change, is given while it waits. The new machine
/// reaches this Mac through its tunnel: when that is off, it is turned on from here.
struct InstallMachineView: View {
    var model: SettingsModel
    /// Whether its tab shows: hidden, it keeps waiting, its keys left to the other tab.
    var shown = true
    var done: () -> Void
    @State private var name = ""
    @State private var command: InstallCommand?
    @State private var step = ""
    @State private var error: String?
    @State private var tunnelOff = false
    @State private var making = false
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let command {
                VStack(alignment: .leading, spacing: 6) {
                    ScrollView {
                        Text(verbatim: command.command)
                            .font(.system(size: Theme.capSize, design: .monospaced)).foregroundStyle(Color(Theme.t1))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 10).padding(.vertical, 8)
                    }
                    .frame(height: 132)
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color(Theme.line), lineWidth: 1))
                    Text("在新服务器上，以运行 Host 的用户执行。")
                        .font(.system(size: Theme.capSize)).foregroundStyle(Color(Theme.t3))
                    if let expires = command.expires, error == nil {
                        // Counted down; run out, the wait below says so and offers a new one.
                        TimelineView(.periodic(from: .now, by: 1)) { timeline in
                            let left = max(0, Int(expires.timeIntervalSince(timeline.date).rounded(.up)))
                            let time = "\(left / 60):" + String(format: "%02d", left % 60)
                            Text(String(localized: "\(time) 后失效 · 只能装一台")).monospacedDigit()
                        }
                        .font(.system(size: Theme.capSize)).foregroundStyle(Color(Theme.t3))
                    }
                }
                VStack(alignment: .leading, spacing: 6) {
                    Text("名称").font(.system(size: Theme.metaSize, weight: .medium)).foregroundStyle(Color(Theme.t2))
                    TextField("", text: $name).textFieldStyle(.plain)
                        .inputBox(String(localized: "选填，默认用服务器自己的名字"), empty: name.isEmpty).font(.orzenUI)
                }
                if let error {
                    Text(error).font(.orzenMeta).foregroundStyle(Color(Theme.fail))
                } else {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text(step).font(.orzenMeta).foregroundStyle(Color(Theme.t2))
                    }
                }
            } else if tunnelOff {
                SettingsWords(title: String(localized: "先打开这台 Mac 的远程连接"),
                              detail: String(localized: "新服务器经它连回这台 Mac。不用账号、VPN 或开放端口。"))
            } else if let error {
                Text(error).font(.orzenMeta).foregroundStyle(Color(Theme.fail))
            } else {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("正在生成安装命令…").font(.orzenMeta).foregroundStyle(Color(Theme.t2))
                }
                .frame(minHeight: 40)
            }
            HStack(spacing: 8) {
                Spacer()
                CardButton(title: String(localized: "取消"), style: .soft, shortcut: shown ? .cancelAction : nil) { done() }
                if command != nil, error == nil {
                    CardButton(title: copied ? String(localized: "已拷贝") : String(localized: "拷贝命令"), style: .solid, shortcut: shown ? .defaultAction : nil) { copy() }
                } else if tunnelOff {
                    CardButton(title: making ? String(localized: "正在打开…") : String(localized: "打开"), style: .solid, shortcut: shown ? .defaultAction : nil) { openTunnel() }
                        .disabled(making)
                } else if error != nil {
                    CardButton(title: String(localized: "重新生成"), style: .solid, shortcut: shown ? .defaultAction : nil) { Task { await make() } }
                        .disabled(making)
                }
            }
        }
        .task { await make() }
        // Waiting for the machine ends with the sheet.
        .task(id: command) {
            guard let command else { return }
            step = String(localized: "等待服务器装好…")
            error = await model.completeInstall(command, name: { name }) { step = $0 }
            if error == nil, !Task.isCancelled { done() }
        }
    }

    /// The command, from this Mac's Host. Without its tunnel up there is none: off, it is offered
    /// to turn on; starting, it is waited for.
    private func make() async {
        making = true
        error = nil
        command = nil
        copied = false
        defer { making = false }
        guard await model.tunnelOn() != false else {
            tunnelOff = true
            return
        }
        tunnelOff = false
        // Just turned on, the tunnel takes a few seconds to come up.
        for _ in 0..<10 {
            do {
                command = try await model.installCommand()
                return
            } catch let failure as HostErrorBody where failure.code == "unsupported" {
                try? await Task.sleep(for: .seconds(2))
                if Task.isCancelled { return }
            } catch {
                self.error = error.localizedDescription
                return
            }
        }
        error = String(localized: "这台 Mac 的远程连接还没有连上，请稍后重新生成。")
    }

    /// Turns this Mac's tunnel on, then makes the command once it has started.
    private func openTunnel() {
        making = true
        Task {
            if let failure = await model.openTunnel() {
                tunnelOff = false
                error = failure
                making = false
            } else {
                await make()
            }
        }
    }

    private func copy() {
        guard let command else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(command.command, forType: .string)
        copied = true
        Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
    }
}
