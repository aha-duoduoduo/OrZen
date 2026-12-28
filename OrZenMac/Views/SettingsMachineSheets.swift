import AppKit
import OrZenKit
import SwiftUI

struct AddMachineSheet: View {
    var model: SettingsModel
    @Environment(\.dismiss) private var dismiss
    @State private var installing = true
    @State private var addresses = ""
    @State private var token = ""
    @State private var error: String?
    @State private var checking = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("添加主机").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
            CapsuleChoice(options: [.init(id: true, title: String(localized: "新服务器")), .init(id: false, title: String(localized: "已装好的主机"))],
                          chosen: installing) { installing = $0 }
            ZStack(alignment: .top) {
                InstallMachineView(model: model, shown: installing) { dismiss() }
                    .frame(maxHeight: installing ? nil : 0).clipped().opacity(installing ? 1 : 0)
                    .allowsHitTesting(installing).accessibilityHidden(!installing)
                if !installing { VStack(alignment: .leading, spacing: 14) { existing } }
            }
        }
        .sheetSurface()
        .frame(width: 440)
    }

    @ViewBuilder private var existing: some View {
        field(String(localized: "地址"), hint: String(localized: "那台主机的 IP 或域名加端口，例如 192.168.1.20:\(String(Identity.hostPort))。有几个就写几行。")) {
            TextEditor(text: $addresses).frame(height: 40)
                .scrollContentBackground(.hidden).padding(.horizontal, -5)
                .inputBox(empty: addresses.isEmpty, height: nil)
                .font(.system(size: Theme.uiSize, design: .monospaced))
        }
        field(String(localized: "令牌"), hint: String(localized: "装 Host 时生成。Linux 上在 ~/.config/orzen-host/token 文件里。")) {
            SecureField("", text: $token).textFieldStyle(.plain)
                .inputBox(empty: token.isEmpty).font(.orzenUI)
        }
        if let error { Text(error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)) }
        HStack(spacing: 8) {
            Spacer()
            CardButton(title: String(localized: "取消"), style: .soft, shortcut: .cancelAction) { dismiss() }
            CardButton(title: checking ? String(localized: "正在连接…") : String(localized: "添加"), style: .solid, shortcut: .defaultAction) { add() }
                .disabled(checking || addresses.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || token.isEmpty)
        }
    }

    private func field<Content: View>(_ title: String, hint: String? = nil, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.system(size: Theme.metaSize, weight: .medium)).foregroundStyle(Color(Theme.t2))
            content()
            if let hint { Text(hint).font(.system(size: Theme.capSize)).foregroundStyle(Color(Theme.t3)) }
        }
    }

    private func add() {
        checking = true
        error = nil
        Task {
            if let message = await model.addMachine(addresses: addresses, token: token) {
                error = message
                checking = false
            } else {
                dismiss()
            }
        }
    }
}

struct RenameMachineSheet: View {
    var model: SettingsModel
    var host: HostModel
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var saving = false
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("重命名").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
            TextField("", text: $name).textFieldStyle(.plain).inputBox(empty: false).font(.orzenUI)
                .onChange(of: name) { failure = nil }
            if let failure {
                Text(failure).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 8) {
                Spacer()
                CardButton(title: String(localized: "取消"), style: .soft, shortcut: .cancelAction) { dismiss() }
                CardButton(title: String(localized: "保存"), style: .solid, shortcut: .defaultAction) {
                    saving = true
                    Task {
                        do {
                            try await model.app.renameMachine(host.id, to: name)
                            dismiss()
                        } catch {
                            failure = error.localizedDescription
                        }
                        saving = false
                    }
                }
                .disabled(saving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .sheetSurface()
        .frame(width: 360)
        .onAppear { name = host.name }
    }
}
