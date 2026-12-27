import AppKit
import OrZenVoiceCore
import SwiftUI
import UniformTypeIdentifiers

struct VoiceSettingsRows: View {
    private enum PendingConfirm {
        case removeService(VoiceCustomServiceRecord)
        case clearModels(VoiceCustomServiceRecord)
        case redownloadModels(VoiceCustomServiceRecord)

        var title: String {
            switch self {
            case .removeService(let record): String(localized: "移除“\(record.manifest.name)”？")
            case .clearModels(let record): String(localized: "清除“\(record.manifest.name)”的模型？")
            case .redownloadModels(let record): String(localized: "重新下载“\(record.manifest.name)”的模型？")
            }
        }

        var actionTitle: String {
            switch self {
            case .removeService: String(localized: "移除")
            case .clearModels: String(localized: "清除")
            case .redownloadModels: String(localized: "重新下载")
            }
        }
    }

    @State private var model = VoiceSettingsModel()
    @State private var pendingConfirm: PendingConfirm?
    @AppStorage(VoicePreferences.sendsKey) private var sends = false

    var body: some View {
        Group {
            SettingsRow(title: String(localized: "语音识别"), first: true) {
                Picker("", selection: Binding(get: { model.mode }, set: { model.selectMode($0) })) {
                    ForEach(VoiceServiceMode.allCases) { mode in
                        Text(VoiceSettingsModel.title(for: mode)).tag(mode)
                    }
                }
                .settingsMenu()
            }
            .onAppear { model.appeared() }
            switch model.mode {
            case .builtIn:
                EmptyView()
            case .openAI:
                openAIRows
            case .custom:
                customRows
            }
            SettingsRow(title: String(localized: "说完直接发送"), detail: String(localized: "松开后不用再按发送")) {
                Toggle("", isOn: $sends).toggleStyle(.switch).labelsHidden()
            }
        }
        .confirmationDialog(
            pendingConfirm?.title ?? "",
            isPresented: Binding(get: { pendingConfirm != nil }, set: { if !$0 { pendingConfirm = nil } }),
            titleVisibility: .visible
        ) {
            if let action = pendingConfirm {
                Button(action.actionTitle, role: .destructive) {
                    performConfirmed(action)
                    pendingConfirm = nil
                }
            }
            Button(String(localized: "取消"), role: .cancel) { pendingConfirm = nil }
        }
        .onChange(of: model.syncRevision) { _, _ in
            model.reloadIfNeeded()
        }
    }

    private func performConfirmed(_ action: PendingConfirm) {
        switch action {
        case .removeService(let record):
            model.removeCustomService(record.id)
        case .clearModels(let record):
            if model.selectedCustomService?.id == record.id {
                model.clearModels()
            } else {
                VoiceModelManager.shared.clearModels(for: record)
            }
        case .redownloadModels(let record):
            if model.selectedCustomService?.id == record.id {
                model.downloadModels(redownload: true)
            } else {
                VoiceModelManager.shared.startDownload(for: record, redownload: true)
            }
        }
    }

    @ViewBuilder private var openAIRows: some View {
        SettingsRow(title: String(localized: "接口地址")) {
            VoiceMacTextField(
                text: $model.openAIBaseURL,
                placeholder: VoiceOpenAIConfig.defaultBaseURL,
                onCommit: model.saveOpenAIBaseURL
            )
        }
        SettingsRow(title: String(localized: "密钥")) {
            VoiceMacSecretField(
                text: $model.openAIAPIKey,
                placeholder: model.openAIAPIKey.isEmpty ? String(localized: "输入密钥") : String(localized: "已保存"),
                onCommit: model.saveOpenAIAPIKey
            )
        }
        SettingsRow(title: String(localized: "模型")) {
            VoiceMacTextField(
                text: $model.openAIModel,
                placeholder: VoiceOpenAIConfig.defaultModel,
                onCommit: model.saveOpenAIModel
            )
        }
        SettingsRow(title: String(localized: "语言")) {
            VoiceMacTextField(
                text: $model.openAILanguage,
                placeholder: String(localized: "自动"),
                onCommit: model.saveOpenAILanguage
            )
        }
        if let error = model.openAIError {
            HStack {
                Text(error).font(.orzenMeta).foregroundStyle(Color(Theme.fail))
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Theme.rowPad)
            .padding(.vertical, 8)
            .overlay(alignment: .top) { SettingsLine() }
        }
    }

    @ViewBuilder private var customRows: some View {
        SettingsRow(title: String(localized: "自定义识别服务")) {
            HStack(spacing: 8) {
                CardButton(title: String(localized: "导入文件"), style: .soft, small: true) { pickFile() }
                    .fixedSize()
                    .disabled(model.isImportingURL)
                CardButton(
                    title: model.isImportingURL ? String(localized: "导入中…") : String(localized: "从剪贴板导入"),
                    style: .soft,
                    small: true
                ) { pasteImport() }
                    .fixedSize()
                    .disabled(model.isImportingURL)
            }
        }
        ForEach(model.customServices) { record in
            customServiceRow(record)
        }
        if let selected = model.selectedCustomService {
            if !selected.manifest.models.isEmpty {
                customModelRow(selected)
            }
            ForEach(selected.manifest.fields) { field in
                customFieldRow(serviceID: selected.id, field: field)
                    .id("\(selected.id):\(field.key):\(field.type.rawValue)")
            }
        }
        if let error = model.customError {
            HStack {
                Text(error).font(.orzenMeta).foregroundStyle(Color(Theme.fail))
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Theme.rowPad)
            .padding(.vertical, 8)
            .overlay(alignment: .top) { SettingsLine() }
        }
    }

    private func customServiceRow(_ record: VoiceCustomServiceRecord) -> some View {
        let isSelected = model.selectedCustomService?.id == record.id
        let hasNewer = VoiceUpdateCheck.shared.hasNewer(record.id)
        let statusText = hasNewer ? String(localized: "有更新") : serviceSummaryStatus(record)
        return HStack(spacing: 10) {
            Button {
                model.selectCustomService(record.id)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                        .font(.system(size: 13))
                        .foregroundStyle(isSelected ? Color(Theme.t1) : Color(Theme.t3))
                    Text(verbatim: record.manifest.name)
                        .font(.orzenUI)
                        .foregroundStyle(Color(Theme.t1))
                        .lineLimit(1)
                    if let statusText {
                        Text(statusText)
                            .font(.orzenMeta)
                            .foregroundStyle(Color(hasNewer ? Theme.warm : Theme.t3))
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("voice-service-select-\(record.id)")

            HStack(spacing: 8) {
                if record.hasSourceURL {
                    let updating = model.isUpdating(serviceID: record.id)
                    CardButton(
                        title: updating ? String(localized: "更新中…") : String(localized: "更新"),
                        style: .soft,
                        small: true
                    ) {
                        model.updateCustomService(record.id)
                    }
                    .fixedSize()
                    .disabled(updating)
                    .accessibilityIdentifier("voice-service-update-\(record.id)")
                }
                CardButton(title: String(localized: "移除"), style: .soft, small: true) {
                    pendingConfirm = .removeService(record)
                }
                .fixedSize()
                .accessibilityIdentifier("voice-service-remove-\(record.id)")
            }
        }
        .padding(.horizontal, Theme.rowPad)
        .padding(.vertical, 10)
        .overlay(alignment: .top) { SettingsLine() }
    }

    @ViewBuilder private func customModelRow(_ record: VoiceCustomServiceRecord) -> some View {
        let state = model.modelState(for: record)
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(record.pendingModels == nil ? String(localized: "端侧模型") : String(localized: "新版本的端侧模型"))
                        .font(.orzenUI)
                        .foregroundStyle(Color(Theme.t1))
                    Text(modelStatusDetail(state))
                        .font(.orzenMeta)
                        .foregroundStyle(modelStatusColor(state))
                        .lineLimit(2)
                }
                Spacer(minLength: 8)
                modelActionButtons(state, record: record)
            }
            if case .downloading(let done, let total, _) = state {
                if let total, total > 0 {
                    ProgressView(value: min(1.0, Double(done) / Double(total)))
                        .progressViewStyle(.linear)
                } else {
                    ProgressView()
                        .progressViewStyle(.linear)
                }
            } else if case .verifying = state {
                ProgressView().progressViewStyle(.linear)
            } else if case .extracting = state {
                ProgressView().progressViewStyle(.linear)
            } else if case .preparing = state {
                ProgressView().progressViewStyle(.linear)
            }
        }
        .padding(.horizontal, Theme.rowPad)
        .padding(.vertical, 11)
        .overlay(alignment: .top) { SettingsLine() }
    }

    @ViewBuilder private func modelActionButtons(_ state: VoiceModelState, record: VoiceCustomServiceRecord) -> some View {
        switch state {
        case .notNeeded:
            EmptyView()
        case .notDownloaded(_, let resumable):
            HStack(spacing: 8) {
                CardButton(
                    title: resumable > 0 ? String(localized: "继续下载") : String(localized: "下载模型"),
                    style: .soft, small: true
                ) { model.downloadModels(redownload: false) }
                    .fixedSize()
                if resumable > 0 {
                    CardButton(title: String(localized: "重新下载"), style: .soft, small: true) {
                        model.downloadModels(redownload: true)
                    }
                    .fixedSize()
                }
            }
        case .downloading:
            CardButton(title: String(localized: "暂停"), style: .soft, small: true) {
                model.pauseModelDownload()
            }
            .fixedSize()
        case .paused:
            HStack(spacing: 8) {
                CardButton(title: String(localized: "继续下载"), style: .soft, small: true) {
                    model.downloadModels(redownload: false)
                }
                .fixedSize()
                CardButton(title: String(localized: "重新下载"), style: .soft, small: true) {
                    model.downloadModels(redownload: true)
                }
                .fixedSize()
            }
        case .verifying, .extracting, .preparing:
            CardButton(title: String(localized: "取消"), style: .soft, small: true) {
                model.pauseModelDownload()
            }
            .fixedSize()
        case .ready:
            HStack(spacing: 8) {
                CardButton(title: String(localized: "重新下载"), style: .soft, small: true) {
                    pendingConfirm = .redownloadModels(record)
                }
                .fixedSize()
                CardButton(title: String(localized: "清除模型"), style: .soft, small: true) {
                    pendingConfirm = .clearModels(record)
                }
                .fixedSize()
            }
        case .failed(_, let canResume):
            HStack(spacing: 8) {
                if canResume {
                    CardButton(title: String(localized: "继续下载"), style: .soft, small: true) {
                        model.downloadModels(redownload: false)
                    }
                    .fixedSize()
                }
                CardButton(title: String(localized: "重新下载"), style: .soft, small: true) {
                    model.downloadModels(redownload: true)
                }
                .fixedSize()
            }
        }
    }

    @ViewBuilder private func customFieldRow(serviceID: String, field: VoiceFieldSpec) -> some View {
        let binding = Binding<String>(
            get: {
                guard model.selectedCustomService?.id == serviceID else { return field.defaultValue ?? "" }
                return model.customFieldValues[field.key] ?? field.defaultValue ?? ""
            },
            set: {
                guard model.selectedCustomService?.id == serviceID else { return }
                model.customFieldValues[field.key] = $0
            }
        )
        SettingsRow(title: field.label) {
            switch field.type {
            case .text:
                VoiceMacTextField(
                    text: binding,
                    placeholder: field.placeholder ?? field.defaultValue ?? "",
                    onCommit: { model.saveCustomField(serviceID: serviceID, field: field, value: binding.wrappedValue) }
                )
            case .secret:
                VoiceMacSecretField(
                    text: binding,
                    placeholder: binding.wrappedValue.isEmpty ? (field.placeholder ?? String(localized: "输入密钥")) : String(localized: "已保存"),
                    onCommit: { model.saveCustomField(serviceID: serviceID, field: field, value: binding.wrappedValue) }
                )
            case .choice:
                Picker("", selection: Binding(
                    get: {
                        let stored = model.selectedCustomService?.id == serviceID ? model.customFieldValues[field.key] : nil
                        return VoiceServiceRegistry.effectiveFieldValue(stored: stored, field: field)
                    },
                    set: { model.saveCustomField(serviceID: serviceID, field: field, value: $0) }
                )) {
                    ForEach(field.choices) { choice in
                        Text(verbatim: choice.label).tag(choice.value)
                    }
                }
                .settingsMenu()
            case .boolean:
                Toggle("", isOn: Binding(
                    get: {
                        guard model.selectedCustomService?.id == serviceID else { return (field.defaultValue ?? "false") == "true" }
                        return (model.customFieldValues[field.key] ?? field.defaultValue ?? "false") == "true"
                    },
                    set: { model.saveCustomField(serviceID: serviceID, field: field, value: $0 ? "true" : "false") }
                ))
                .toggleStyle(.switch).labelsHidden()
            }
        }
    }

    private func serviceSummaryStatus(_ record: VoiceCustomServiceRecord) -> String? {
        guard !record.manifest.models.isEmpty else { return nil }
        let state = model.modelState(for: record)
        if record.pendingModels != nil, !state.isActive { return String(localized: "新模型未下载") }
        switch state {
        case .notNeeded: return nil
        case .notDownloaded: return String(localized: "未下载")
        case .downloading(let done, let total, _):
            if let total, total > 0 {
                let pct = Int(min(100, (Double(done) / Double(total)) * 100.0))
                return String(localized: "下载中 \(pct)%")
            }
            return String(localized: "下载中")
        case .paused: return String(localized: "已暂停")
        case .verifying: return String(localized: "校验中")
        case .extracting: return String(localized: "解压中")
        case .preparing: return String(localized: "准备中")
        case .ready: return String(localized: "已就绪")
        case .failed: return String(localized: "下载失败")
        }
    }

    private func modelStatusDetail(_ state: VoiceModelState) -> String {
        switch state {
        case .notNeeded: return ""
        case .notDownloaded(let total, let resumable):
            if resumable > 0, let total {
                return String(localized: "已下载 \(VoiceModelManager.formatBytes(resumable)) / \(VoiceModelManager.formatBytes(total))")
            }
            if let total {
                return String(localized: "约 \(VoiceModelManager.formatBytes(total))")
            }
            return String(localized: "未下载")
        case .downloading(let done, let total, let assetName):
            let namePrefix = assetName.isEmpty ? "" : "\(assetName) · "
            if let total, total > 0 {
                let pct = Int(min(100, (Double(done) / Double(total)) * 100.0))
                return "\(namePrefix)\(VoiceModelManager.formatBytes(done)) / \(VoiceModelManager.formatBytes(total)) (\(pct)%)"
            }
            return "\(namePrefix)\(VoiceModelManager.formatBytes(done))"
        case .paused(let done, let total):
            if let total, total > 0 {
                return String(localized: "已暂停 · \(VoiceModelManager.formatBytes(done)) / \(VoiceModelManager.formatBytes(total))")
            }
            return String(localized: "已暂停 · \(VoiceModelManager.formatBytes(done))")
        case .verifying(let name): return String(localized: "正在校验 \(name)…")
        case .extracting(let name): return String(localized: "正在解压 \(name)…")
        case .preparing: return String(localized: "正在准备模型…")
        case .ready(let diskBytes): return String(localized: "已就绪 · \(VoiceModelManager.formatBytes(diskBytes))")
        case .failed(let msg, _): return msg
        }
    }

    private func modelStatusColor(_ state: VoiceModelState) -> Color {
        if case .failed = state { return Color(Theme.fail) }
        return Color(Theme.t3)
    }

    private func pickFile() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.javaScript, .plainText, .sourceCode]
        panel.allowsMultipleSelection = false
        panel.canChooseDirectories = false
        panel.begin { response in
            guard response == .OK, let url = panel.url else { return }
            MainActor.assumeIsolated { model.importCustom(from: url) }
        }
    }

    private func pasteImport() {
        let pb = NSPasteboard.general
        var raw = pb.string(forType: .string) ?? pb.string(forType: .URL)
        #if ORZEN_TEST_HOOKS
        // A test leaves the user's clipboard alone.
        raw = UserDefaults.standard.string(forKey: "OrZenVoicePaste") ?? raw
        #endif
        guard let text = raw, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            model.importError = String(localized: "剪贴板里没有文本")
            return
        }
        model.importFromClipboard(text)
    }
}

private struct VoiceMacTextField: View {
    @Binding var text: String
    var placeholder: String
    var onCommit: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        TextField("", text: $text)
            .textFieldStyle(.plain)
            .inputBox(placeholder, empty: text.isEmpty)
            .font(.orzenUI)
            .focused($focused)
            .frame(maxWidth: 320)
            .onSubmit(onCommit)
            .onChange(of: focused) { _, now in if !now { onCommit() } }
            .onDisappear(perform: onCommit)
    }
}

private struct VoiceMacSecretField: View {
    @Binding var text: String
    var placeholder: String
    var onCommit: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        SecureField("", text: $text)
            .textFieldStyle(.plain)
            .inputBox(placeholder, empty: text.isEmpty)
            .font(.orzenUI)
            .focused($focused)
            .frame(maxWidth: 320)
            .onSubmit(onCommit)
            .onChange(of: focused) { _, now in if !now { onCommit() } }
            .onDisappear(perform: onCommit)
    }
}
