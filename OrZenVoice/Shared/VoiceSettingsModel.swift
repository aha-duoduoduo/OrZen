import Foundation
import Observation
import OrZenVoiceCore

/// Coordinates remote script fetches (clipboard URL import and manual updates) across settings
/// view lifecycles so closing/reopening settings cannot launch duplicate concurrent updates for
/// the same service. Only user actions put a script in use; `VoiceUpdateCheck` looks for newer ones.
@MainActor @Observable
final class VoiceScriptSyncCoordinator {
    static let shared = VoiceScriptSyncCoordinator()

    private(set) var isImportingURL = false
    private(set) var updatingServiceIDs: Set<String> = []
    private(set) var revision = 0

    private var importTask: Task<Void, Never>?
    private var updateTasks: [String: Task<Void, Never>] = [:]

    private init() {}

    func importFromURL(
        _ url: URL,
        allowLoopbackHTTP: Bool,
        onFinish: @escaping @MainActor (String?) -> Void
    ) {
        guard !isImportingURL else { return }
        isImportingURL = true
        let choiceBefore = (VoicePreferences.mode, VoicePreferences.custom.selectedID())
        importTask = Task {
            defer {
                self.isImportingURL = false
                self.importTask = nil
            }
            do {
                let source = try await VoiceScriptFetcher.fetch(url: url, allowLoopbackHTTP: allowLoopbackHTTP)
                try Task.checkCancellation()
                let unchanged = VoicePreferences.mode == choiceBefore.0
                    && VoicePreferences.custom.selectedID() == choiceBefore.1
                try VoicePreferences.custom.importService(source: source, sourceURL: url.absoluteString, select: unchanged)
                self.revision += 1
                onFinish(nil)
            } catch is CancellationError {
                onFinish(nil)
            } catch {
                onFinish(VoiceSettingsModel.message(for: error))
            }
        }
    }

    func updateService(
        id: String,
        allowLoopbackHTTP: Bool,
        onFinish: @escaping @MainActor (String?) -> Void
    ) {
        guard !updatingServiceIDs.contains(id) else { return }
        guard let rawURL = VoicePreferences.custom.sourceURL(for: id) else {
            onFinish(String(localized: "未找到该服务的来源链接"))
            return
        }
        guard let parsedURL = URL(string: rawURL) else {
            onFinish(String(localized: "链接地址无效"))
            return
        }
        let validURL: URL
        switch VoiceScriptFetcher.validateURL(parsedURL, allowLoopbackHTTP: allowLoopbackHTTP) {
        case .success(let url):
            validURL = url
        case .failure(let error):
            onFinish(error.message)
            return
        }

        updatingServiceIDs.insert(id)
        updateTasks[id] = Task {
            defer {
                self.updatingServiceIDs.remove(id)
                self.updateTasks.removeValue(forKey: id)
            }
            do {
                let source = try await VoiceScriptFetcher.fetch(url: validURL, allowLoopbackHTTP: allowLoopbackHTTP)
                try Task.checkCancellation()
                let outcome = try VoicePreferences.custom.update(id: id, source: source)
                VoiceModelManager.shared.settle(after: outcome)
                VoiceUpdateCheck.shared.updated(id)
                self.revision += 1
                onFinish(nil)
            } catch is CancellationError {
                onFinish(nil)
            } catch {
                onFinish(VoiceSettingsModel.message(for: error))
            }
        }
    }

    /// A staged update was put in use: settings read the services again.
    func servicesChanged() {
        revision += 1
    }

    func cancelUpdate(serviceID: String) {
        updateTasks.removeValue(forKey: serviceID)?.cancel()
        updatingServiceIDs.remove(serviceID)
    }
}

@MainActor @Observable
final class VoiceSettingsModel {
    nonisolated static var allowLoopbackHTTP: Bool {
        #if ORZEN_TEST_HOOKS
        true
        #else
        false
        #endif
    }
    var mode: VoiceServiceMode
    var openAIBaseURL: String
    var openAIAPIKey: String
    var openAIModel: String
    var openAILanguage: String

    private(set) var customServices: [VoiceCustomServiceRecord] = []
    private(set) var selectedCustomID: String?
    private var fieldEditor = VoiceCustomFieldEditor()
    var customFieldValues: [String: String] {
        get { fieldEditor.values }
        set { fieldEditor.values = newValue }
    }
    var importError: String?
    private(set) var listLoadError: String?
    var openAIError: String?
    private var openAIKeyUnreadable = false
    private var lastAppliedSyncRevision = VoiceScriptSyncCoordinator.shared.revision

    var customError: String? {
        listLoadError
            ?? importError
            ?? fieldEditor.firstError(in: customServices, selected: selectedCustomService)
    }

    var selectedCustomService: VoiceCustomServiceRecord? {
        if let sid = selectedCustomID, let found = customServices.first(where: { $0.id == sid }) {
            return found
        }
        return customServices.first
    }

    var modelManager: VoiceModelManager { VoiceModelManager.shared }
    var isImportingURL: Bool { VoiceScriptSyncCoordinator.shared.isImportingURL }
    var syncRevision: Int { VoiceScriptSyncCoordinator.shared.revision }

    func isUpdating(serviceID: String) -> Bool {
        VoiceScriptSyncCoordinator.shared.updatingServiceIDs.contains(serviceID)
    }

    init() {
        mode = VoicePreferences.mode
        openAIBaseURL = VoicePreferences.openAIBaseURL
        openAIAPIKey = ""
        openAIModel = VoicePreferences.openAIModel
        openAILanguage = VoicePreferences.openAILanguage
        loadOpenAIAPIKey()
        readCustomServices()
    }

    /// Not as the model is made: that is while views are drawn, and the models' states, shared with
    /// a settings page not yet gone, must not change then (2026-12-26: settings closed and opened
    /// again at this page crashed).
    func appeared() {
        if listLoadError == nil { VoiceModelManager.shared.refresh(for: customServices) }
        VoiceUpdateCheck.shared.checkNow()
    }

    func selectMode(_ next: VoiceServiceMode) {
        guard next != mode else { return }
        if mode == .openAI {
            saveOpenAIBaseURL()
            saveOpenAIAPIKey()
            saveOpenAIModel()
            saveOpenAILanguage()
        } else if mode == .custom {
            flushPendingCustomFields()
        }
        mode = next
        importError = nil
        VoicePreferences.mode = next
        VoiceUpdateCheck.shared.modeChanged()
        if next == .custom {
            reloadCustomServices()
            VoiceUpdateCheck.shared.checkNow()
        } else if next == .openAI, openAIKeyUnreadable, openAIAPIKey.isEmpty {
            loadOpenAIAPIKey()
        }
    }

    func saveOpenAIBaseURL() {
        let before = VoicePreferences.openAIBaseURL
        VoicePreferences.openAIBaseURL = openAIBaseURL
        openAIBaseURL = VoicePreferences.openAIBaseURL
        if openAIBaseURL != before {
            loadOpenAIAPIKey()
            openAIError = nil
        }
    }

    func saveOpenAIAPIKey() {
        let trimmed = openAIAPIKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty, openAIKeyUnreadable {
            openAIAPIKey = ""
            openAIError = nil
            return
        }
        do {
            try VoicePreferences.setOpenAIAPIKey(openAIAPIKey)
            openAIKeyUnreadable = false
            openAIAPIKey = trimmed
            openAIError = nil
        } catch {
            openAIError = Self.message(for: error)
        }
    }

    private func loadOpenAIAPIKey() {
        switch VoicePreferences.openAIAPIKeyState {
        case .value(let key):
            openAIAPIKey = key
            openAIKeyUnreadable = false
        case .missing:
            openAIAPIKey = ""
            openAIKeyUnreadable = false
        case .failed:
            openAIAPIKey = ""
            openAIKeyUnreadable = true
        }
    }

    func saveOpenAIModel() {
        VoicePreferences.openAIModel = openAIModel
        openAIModel = VoicePreferences.openAIModel
    }

    func saveOpenAILanguage() {
        VoicePreferences.openAILanguage = openAILanguage
        openAILanguage = VoicePreferences.openAILanguage
    }

    func selectCustomService(_ id: String) {
        guard id != selectedCustomID else { return }
        flushPendingCustomFields()
        do {
            if try VoicePreferences.custom.select(id: id) {
                VoiceCustomRuntime.shared.teardown(reason: String(localized: "已切换自定义识别服务"))
            }
            importError = nil
        } catch {
            importError = Self.message(for: error)
        }
        reloadCustomServices()
    }

    func importFromClipboard(_ raw: String) {
        flushPendingCustomFields()
        if let parsed = VoiceScriptFetcher.parseClipboardURL(raw, allowLoopbackHTTP: Self.allowLoopbackHTTP) {
            switch parsed {
            case .failure(let error):
                importError = error.message
            case .success(let url):
                importError = nil
                VoiceScriptSyncCoordinator.shared.importFromURL(url, allowLoopbackHTTP: Self.allowLoopbackHTTP) { [weak self] err in
                    guard let self else { return }
                    self.importError = err
                    if err == nil {
                        self.flushPendingCustomFields()
                        self.reloadCustomServices()
                    }
                }
            }
            return
        }
        importCustom(source: raw)
    }

    func updateCustomService(_ id: String) {
        flushPendingCustomFields()
        importError = nil
        VoiceScriptSyncCoordinator.shared.updateService(id: id, allowLoopbackHTTP: Self.allowLoopbackHTTP) { [weak self] err in
            guard let self else { return }
            self.importError = err
            if err == nil {
                self.flushPendingCustomFields()
                self.reloadCustomServices()
            }
        }
    }

    func importCustom(source: String) {
        flushPendingCustomFields()
        do {
            try VoicePreferences.custom.importService(source: source)
            importError = nil
            reloadCustomServices()
        } catch {
            importError = Self.message(for: error)
        }
    }

    func importCustom(from url: URL) {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        do {
            let source = try String(contentsOf: url, encoding: .utf8)
            importCustom(source: source)
        } catch {
            importError = String(localized: "无法读取文件：\(error.localizedDescription)")
        }
    }

    func removeCustomService(_ id: String) {
        if id != selectedCustomID {
            flushPendingCustomFields()
        }
        VoiceScriptSyncCoordinator.shared.cancelUpdate(serviceID: id)
        VoiceModelManager.shared.cancelForRemoval(serviceID: id)
        do {
            if try VoicePreferences.custom.remove(id: id) {
                VoiceCustomRuntime.shared.teardown(reason: String(localized: "自定义识别服务已移除"))
            }
            VoiceUpdateCheck.shared.removed(id)
            fieldEditor.clearService(id)
            importError = nil
        } catch {
            importError = Self.message(for: error)
        }
        reloadCustomServices()
    }

    func reloadIfNeeded() {
        let rev = VoiceScriptSyncCoordinator.shared.revision
        guard rev != lastAppliedSyncRevision else { return }
        lastAppliedSyncRevision = rev
        flushPendingCustomFields()
        reloadCustomServices()
    }

    func saveCustomField(serviceID: String, field: VoiceFieldSpec, value: String) {
        guard mode == .custom,
              let record = selectedCustomService, record.id == serviceID,
              record.manifest.fields.contains(where: { $0.key == field.key && $0.type == field.type }) else { return }
        let outcome = fieldEditor.save(
            value,
            field: field,
            of: record,
            in: VoicePreferences.custom,
            formatError: Self.message(for:)
        )
        if outcome.changed, VoicePreferences.custom.selectedID() == record.id {
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "语音识别设置已更改"))
        }
    }

    @discardableResult
    func flushPendingCustomFields() -> Bool {
        guard let record = selectedCustomService else { return true }
        let outcome = fieldEditor.flush(
            for: record,
            in: VoicePreferences.custom,
            formatError: Self.message(for:)
        )
        if outcome.changed, VoicePreferences.custom.selectedID() == record.id {
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "语音识别设置已更改"))
        }
        return outcome.saved
    }

    func downloadModels(redownload: Bool = false) {
        guard let record = selectedCustomService else { return }
        VoiceModelManager.shared.startDownload(for: record, redownload: redownload)
    }

    func pauseModelDownload() {
        guard let record = selectedCustomService else { return }
        VoiceModelManager.shared.pauseDownload(serviceID: record.id)
    }

    func clearModels() {
        guard let record = selectedCustomService else { return }
        VoiceModelManager.shared.clearModels(for: record)
    }

    func modelState(for record: VoiceCustomServiceRecord) -> VoiceModelState {
        VoiceModelManager.shared.state(for: record)
    }

    static func title(for mode: VoiceServiceMode) -> String {
        switch mode {
        case .builtIn: String(localized: "内置")
        case .openAI: String(localized: "OpenAI 格式")
        case .custom: String(localized: "自定义")
        }
    }

    nonisolated static func message(for error: Error) -> String {
        switch error {
        case VoiceSettingsError.listUnreadable: String(localized: "识别服务列表无法读取")
        case VoiceSettingsError.notSaved: String(localized: "设置没有保存")
        case let error as VoiceServiceError: error.message
        default: error.localizedDescription
        }
    }

    private func reloadCustomServices() {
        readCustomServices()
        if listLoadError == nil { VoiceModelManager.shared.refresh(for: customServices) }
    }

    private func readCustomServices() {
        lastAppliedSyncRevision = VoiceScriptSyncCoordinator.shared.revision
        switch VoicePreferences.custom.loadState() {
        case .unreadable:
            listLoadError = Self.message(for: VoiceSettingsError.listUnreadable)
            customServices = []
            selectedCustomID = nil
            fieldEditor.clearActive()
        case .loaded(let contents):
            listLoadError = nil
            customServices = contents.services
            selectedCustomID = contents.selectedID
            fieldEditor.reload(services: customServices, selected: selectedCustomService, in: VoicePreferences.custom)
        }
    }
}
