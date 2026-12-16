import Foundation
import Observation
import OrZenVoiceCore

/// Coordinates background on-device model downloads and preparation across all imported custom
/// recognition services so downloads survive closing and reopening the settings window.
@MainActor @Observable
final class VoiceModelManager {
    static let shared = VoiceModelManager()

    private(set) var states: [String: VoiceModelState] = [:]
    private var tasks: [String: Task<Void, Never>] = [:]
    private var activeRunIDs: [String: UUID] = [:]

    private init() {}

    func state(for record: VoiceCustomServiceRecord) -> VoiceModelState {
        if let cached = states[record.id] { return cached }
        let inspected = VoiceModelDownloader.inspectState(
            manifest: record.manifest,
            modelsDir: VoicePreferences.custom.modelsDir(for: record.id)
        )
        states[record.id] = inspected
        return inspected
    }

    func refresh(for records: [VoiceCustomServiceRecord]) {
        let validIDs = Set(records.map(\.id))
        for key in Array(states.keys) where !validIDs.contains(key) {
            cancelForRemoval(serviceID: key)
        }
        VoicePreferences.custom.pruneOrphanedServiceDirectories(excludingActive: Set(tasks.keys))
        for record in records {
            VoicePreferences.custom.excludeModelsFromBackup(serviceID: record.id)
            guard tasks[record.id] == nil else { continue }
            states[record.id] = VoiceModelDownloader.inspectState(
                manifest: record.manifest,
                modelsDir: VoicePreferences.custom.modelsDir(for: record.id)
            )
        }
    }

    func startDownload(for record: VoiceCustomServiceRecord, redownload: Bool = false) {
        guard !record.manifest.models.isEmpty else { return }
        let serviceID = record.id
        let previousTask = tasks.removeValue(forKey: serviceID)
        previousTask?.cancel()

        guard let source = VoicePreferences.custom.source(for: serviceID) else {
            activeRunIDs.removeValue(forKey: serviceID)
            states[serviceID] = .failed(message: String(localized: "找不到识别服务脚本"), canResume: false)
            return
        }
        let config = VoicePreferences.custom.resolvedConfig(for: record)
        let store = VoicePreferences.custom.stateStore(for: serviceID)
        let modelsDir = VoicePreferences.custom.modelsDir(for: serviceID)
        let manifest = record.manifest
        let runID = UUID()
        activeRunIDs[serviceID] = runID

        if redownload {
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "正在重新下载模型"))
        }

        let initialTotal = manifest.models.reduce(into: Int64(0)) { acc, item in acc += item.size ?? 0 }
        states[serviceID] = .downloading(
            downloadedBytes: 0,
            totalBytes: initialTotal > 0 ? initialTotal : nil,
            assetName: manifest.models.first?.name ?? ""
        )

        tasks[serviceID] = Task {
            if let previousTask {
                await previousTask.value
            }
            guard !Task.isCancelled, self.activeRunIDs[serviceID] == runID else { return }
            do {
                try await VoiceModelDownloader.downloadAndPrepare(
                    manifest: manifest,
                    source: source,
                    config: config,
                    storage: store,
                    modelsDir: modelsDir,
                    redownload: redownload
                ) { nextState in
                    Task { @MainActor in
                        let manager = VoiceModelManager.shared
                        guard manager.activeRunIDs[serviceID] == runID else { return }
                        manager.states[serviceID] = nextState
                    }
                }
            } catch is CancellationError {
                if self.activeRunIDs[serviceID] == runID {
                    let inspected = VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: modelsDir)
                    if case .notDownloaded(let total, let resumable) = inspected, resumable > 0 {
                        self.states[serviceID] = .paused(downloadedBytes: resumable, totalBytes: total)
                    } else {
                        self.states[serviceID] = inspected
                    }
                }
            } catch {
                if self.activeRunIDs[serviceID] == runID {
                    let msg = (error as? VoiceServiceError)?.message ?? error.localizedDescription
                    let inspected = VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: modelsDir)
                    let canResume: Bool
                    if case .notDownloaded(_, let resumable) = inspected, resumable > 0 {
                        canResume = true
                    } else {
                        canResume = false
                    }
                    self.states[serviceID] = .failed(message: msg, canResume: canResume)
                }
            }
            if self.activeRunIDs[serviceID] == runID {
                self.tasks.removeValue(forKey: serviceID)
                self.activeRunIDs.removeValue(forKey: serviceID)
            }
        }
    }

    func pauseDownload(serviceID: String) {
        tasks[serviceID]?.cancel()
    }

    /// `interrupting` false (after an update): a hold in progress finishes with the models it loaded.
    func clearModels(for record: VoiceCustomServiceRecord, interrupting: Bool = true) {
        let serviceID = record.id
        let previousTask = tasks.removeValue(forKey: serviceID)
        activeRunIDs.removeValue(forKey: serviceID)
        previousTask?.cancel()

        if VoicePreferences.custom.selectedID() == serviceID {
            if interrupting {
                VoiceCustomRuntime.shared.teardown(reason: String(localized: "离线模型已清理"))
            } else {
                VoiceCustomRuntime.shared.teardownWhenIdle()
            }
        }
        let dir = VoicePreferences.custom.modelsDir(for: serviceID)
        let manifest = record.manifest
        guard let previousTask else {
            VoiceModelDownloader.clearModels(in: dir)
            states[serviceID] = VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: dir)
            return
        }
        let clearRunID = UUID()
        activeRunIDs[serviceID] = clearRunID

        tasks[serviceID] = Task {
            await previousTask.value
            guard self.activeRunIDs[serviceID] == clearRunID else { return }
            VoiceModelDownloader.clearModels(in: dir)
            self.states[serviceID] = VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: dir)
            self.tasks.removeValue(forKey: serviceID)
            self.activeRunIDs.removeValue(forKey: serviceID)
        }
    }

    func cancelForRemoval(serviceID: String) {
        let previousTask = tasks.removeValue(forKey: serviceID)
        activeRunIDs.removeValue(forKey: serviceID)
        states.removeValue(forKey: serviceID)
        previousTask?.cancel()
        if let previousTask {
            // Wait for any active extraction or prepare worker to exit before final directory sweep
            // so nothing can recreate files inside a removed service's folder.
            Task {
                await previousTask.value
                VoicePreferences.custom.deleteServiceDirectoryIfRemoved(id: serviceID)
            }
        }
    }

    static func formatBytes(_ bytes: Int64) -> String {
        ByteCountFormatter.string(fromByteCount: max(0, bytes), countStyle: .file)
    }
}
