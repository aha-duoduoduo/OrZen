import Foundation
import Observation
import OrZenVoiceCore

/// Coordinates remote script fetches (clipboard URL import and manual updates) across settings
/// view lifecycles so closing/reopening settings cannot launch duplicate concurrent updates for
/// the same service. Never runs automatically or on a timer; only triggered by user actions.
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
        let choiceBefore = (VoicePreferences.mode, VoicePreferences.selectedCustomServiceID())
        importTask = Task {
            defer {
                self.isImportingURL = false
                self.importTask = nil
            }
            do {
                let source = try await VoiceScriptFetcher.fetch(url: url, allowLoopbackHTTP: allowLoopbackHTTP)
                try Task.checkCancellation()
                let unchanged = VoicePreferences.mode == choiceBefore.0
                    && VoicePreferences.selectedCustomServiceID() == choiceBefore.1
                let record = try VoicePreferences.importCustom(source: source, sourceURL: url.absoluteString, select: unchanged)
                if !record.manifest.models.isEmpty {
                    _ = VoiceModelManager.shared.state(for: record)
                }
                self.revision += 1
                onFinish(nil)
            } catch is CancellationError {
                onFinish(nil)
            } catch {
                let msg = (error as? VoiceServiceError)?.message ?? error.localizedDescription
                onFinish(msg)
            }
        }
    }

    func updateService(
        id: String,
        allowLoopbackHTTP: Bool,
        onFinish: @escaping @MainActor (String?) -> Void
    ) {
        guard !updatingServiceIDs.contains(id) else { return }
        guard let rawURL = VoicePreferences.customSourceURL(for: id) else {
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
                let outcome = try VoicePreferences.updateCustom(id: id, source: source)
                if outcome.modelsChanged {
                    VoiceModelManager.shared.clearModels(for: outcome.record, interrupting: false)
                }
                self.revision += 1
                onFinish(nil)
            } catch is CancellationError {
                onFinish(nil)
            } catch {
                let msg = (error as? VoiceServiceError)?.message ?? error.localizedDescription
                onFinish(msg)
            }
        }
    }

    func cancelUpdate(serviceID: String) {
        updateTasks.removeValue(forKey: serviceID)?.cancel()
        updatingServiceIDs.remove(serviceID)
    }
}

/// Shared settings state for voice recognition on both Mac and iPhone/iPad.
@MainActor @Observable
final class VoiceSettingsModel {
    private static var allowLoopbackHTTP: Bool {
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
    var customFieldValues: [String: String] = [:]
    var importError: String?
    private var lastAppliedSyncRevision = VoiceScriptSyncCoordinator.shared.revision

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
        openAIAPIKey = VoicePreferences.openAIAPIKey
        openAIModel = VoicePreferences.openAIModel
        openAILanguage = VoicePreferences.openAILanguage
        reloadCustomServices()
    }

    func selectMode(_ next: VoiceServiceMode) {
        guard next != mode else { return }
        flushPendingCustomFields()
        mode = next
        importError = nil
        VoicePreferences.mode = next
    }

    func saveOpenAIBaseURL() {
        VoicePreferences.openAIBaseURL = openAIBaseURL
        openAIBaseURL = VoicePreferences.openAIBaseURL
    }

    func saveOpenAIAPIKey() {
        VoicePreferences.openAIAPIKey = openAIAPIKey
        openAIAPIKey = VoicePreferences.openAIAPIKey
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
        VoicePreferences.selectCustomService(id: id)
        importError = nil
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
            let record = try VoicePreferences.importCustom(source: source)
            importError = nil
            reloadCustomServices()
            if !record.manifest.models.isEmpty {
                _ = VoiceModelManager.shared.state(for: record)
            }
        } catch {
            importError = (error as? VoiceServiceError)?.message ?? error.localizedDescription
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
        VoiceScriptSyncCoordinator.shared.cancelUpdate(serviceID: id)
        VoiceModelManager.shared.cancelForRemoval(serviceID: id)
        VoicePreferences.removeCustomService(id: id)
        importError = nil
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
        guard let record = selectedCustomService, record.id == serviceID,
              record.manifest.fields.contains(where: { $0.key == field.key && $0.type == field.type }) else { return }
        customFieldValues[field.key] = value
        guard VoicePreferences.customFieldValue(serviceID: record.id, field: field) != value else { return }
        VoicePreferences.setCustomFieldValue(value, serviceID: record.id, field: field)
    }

    func flushPendingCustomFields() {
        guard let record = selectedCustomService else { return }
        for field in record.manifest.fields {
            guard let value = customFieldValues[field.key] else { continue }
            if VoicePreferences.customFieldValue(serviceID: record.id, field: field) != value {
                VoicePreferences.setCustomFieldValue(value, serviceID: record.id, field: field)
            }
        }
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

    private func reloadCustomServices() {
        lastAppliedSyncRevision = VoiceScriptSyncCoordinator.shared.revision
        customServices = VoicePreferences.customServices()
        selectedCustomID = VoicePreferences.selectedCustomServiceID()
        VoiceModelManager.shared.refresh(for: customServices)
        if let selected = selectedCustomService {
            loadCustomFieldValues(for: selected)
        } else {
            customFieldValues = [:]
        }
    }

    private func loadCustomFieldValues(for record: VoiceCustomServiceRecord) {
        var values: [String: String] = [:]
        for field in record.manifest.fields {
            values[field.key] = VoicePreferences.customFieldValue(serviceID: record.id, field: field)
        }
        customFieldValues = values
    }
}
