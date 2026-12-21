import Foundation
import Observation
import OrZenVoiceCore

@MainActor @Observable
final class VoiceModelManager {
    static let shared = VoiceModelManager()

    private(set) var states: [String: VoiceModelState] = [:]
    private var tasks: [String: Task<Void, Never>] = [:]
    private var activeRunIDs: [String: UUID] = [:]
    private var pendingRuns: Set<String> = []

    private init() {}

    /// The models shown in settings: those of an update waiting for them while there is one (the
    /// version in use keeps its own until they are ready), else the service's.
    func state(for record: VoiceCustomServiceRecord) -> VoiceModelState {
        if let cached = states[record.id] { return cached }
        let inspected = Self.inspect(record)
        states[record.id] = inspected
        return inspected
    }

    private struct Target {
        let source: String?
        let manifest: VoiceCustomManifest
        let modelsDir: URL
        let storage: VoiceStateStore
        let config: [String: String]
        let pending: Bool
    }

    /// What a download of the service's models is for, as the list has it now (a page of settings
    /// can hold a record from before an update went in): the update waiting for its models, with
    /// its own fields' values and state, or the version in use.
    private static func target(_ record: VoiceCustomServiceRecord) -> Target {
        let custom = VoicePreferences.custom
        let record = custom.services().first { $0.id == record.id } ?? record
        if let pending = custom.pendingUpdate(for: record.id) {
            var next = record
            next.manifest = pending.manifest
            return Target(source: pending.source, manifest: pending.manifest, modelsDir: pending.modelsDir,
                          storage: pending.storage, config: custom.resolvedConfig(for: next), pending: true)
        }
        return Target(source: custom.source(for: record.id), manifest: record.manifest, modelsDir: custom.modelsDir(for: record.id),
                      storage: custom.stateStore(for: record.id), config: custom.resolvedConfig(for: record), pending: false)
    }

    private static func inspect(_ record: VoiceCustomServiceRecord) -> VoiceModelState {
        let target = target(record)
        return VoiceModelDownloader.inspectState(manifest: target.manifest, modelsDir: target.modelsDir)
    }

    /// After the service was updated from its link: an update with new models downloads them; one
    /// that needs no models drops the old ones; one that dropped an update waiting for its models
    /// stops that download.
    func settle(after outcome: VoiceCustomUpdateResult) {
        let id = outcome.record.id
        if outcome.staged {
            startDownload(for: outcome.record)
        } else if outcome.modelsChanged {
            clearModels(for: outcome.record, interrupting: false)
        } else if pendingRuns.contains(id) {
            tasks[id]?.cancel()
        } else if tasks[id] == nil {
            states[id] = Self.inspect(outcome.record)
        }
    }

    /// Puts an update whose models are ready in place, once nothing is being listened to.
    private func finishUpdate(_ serviceID: String) {
        VoiceCustomRuntime.shared.replaceWhenIdle {
            let outcome = Result { try VoicePreferences.custom.finishUpdate(id: serviceID) }
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    let manager = VoiceModelManager.shared
                    switch outcome {
                    case .success(let updated?):
                        if manager.tasks[serviceID] == nil { manager.states[serviceID] = Self.inspect(updated) }
                        VoiceScriptSyncCoordinator.shared.servicesChanged()
                    case .success(nil):
                        if manager.tasks[serviceID] == nil,
                           let record = VoicePreferences.custom.services().first(where: { $0.id == serviceID }) {
                            manager.states[serviceID] = Self.inspect(record)
                        }
                    case .failure(let error):
                        let msg = (error as? VoiceServiceError)?.message ?? error.localizedDescription
                        manager.states[serviceID] = .failed(message: msg, canResume: false)
                    }
                }
            }
        }
    }

    /// The state once a download stopped: the update it was for may have been dropped meanwhile.
    private static func stoppedState(_ record: VoiceCustomServiceRecord, ran target: Target, failure: String?) -> VoiceModelState {
        let now = Self.target(record)
        guard now.modelsDir == target.modelsDir else { return Self.inspect(record) }
        let inspected = VoiceModelDownloader.inspectState(manifest: target.manifest, modelsDir: target.modelsDir)
        let resumable: Int64
        if case .notDownloaded(_, let bytes) = inspected { resumable = bytes } else { resumable = 0 }
        if let failure { return .failed(message: failure, canResume: resumable > 0) }
        if case .notDownloaded(let total, _) = inspected, resumable > 0 { return .paused(downloadedBytes: resumable, totalBytes: total) }
        return inspected
    }

    func refresh(for records: [VoiceCustomServiceRecord]) {
        let validIDs = Set(records.map(\.id))
        for key in Array(states.keys) where !validIDs.contains(key) {
            cancelForRemoval(serviceID: key)
        }
        let custom = VoicePreferences.custom
        custom.pruneOrphanedServiceDirectories(excludingActive: Set(tasks.keys))
        for record in records {
            custom.excludeModelsFromBackup(serviceID: record.id)
            guard tasks[record.id] == nil else { continue }
            custom.removeUpdateLeftovers(id: record.id)
            // Ready but not yet in place: the app was gone before, or as, it went in.
            if record.pendingModels != nil, let pending = custom.pendingUpdate(for: record.id),
               [pending.modelsDir, custom.modelsDir(for: record.id)].contains(where: {
                   VoiceModelDownloader.inspectState(manifest: pending.manifest, modelsDir: $0).isReady
               }) {
                finishUpdate(record.id)
            }
            states[record.id] = Self.inspect(record)
        }
    }

    func startDownload(for record: VoiceCustomServiceRecord, redownload: Bool = false) {
        let target = Self.target(record)
        guard !target.manifest.models.isEmpty else { return }
        let serviceID = record.id
        let previousTask = tasks.removeValue(forKey: serviceID)
        previousTask?.cancel()

        guard let source = target.source else {
            activeRunIDs.removeValue(forKey: serviceID)
            states[serviceID] = .failed(message: String(localized: "找不到识别服务脚本"), canResume: false)
            return
        }
        let config = target.config
        let store = target.storage
        let modelsDir = target.modelsDir
        let manifest = target.manifest
        let runID = UUID()
        activeRunIDs[serviceID] = runID
        if target.pending { pendingRuns.insert(serviceID) } else { pendingRuns.remove(serviceID) }

        if redownload, !target.pending {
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
                if target.pending, self.activeRunIDs[serviceID] == runID {
                    self.finishUpdate(serviceID)
                }
            } catch is CancellationError {
                if self.activeRunIDs[serviceID] == runID {
                    self.states[serviceID] = Self.stoppedState(record, ran: target, failure: nil)
                }
            } catch {
                if self.activeRunIDs[serviceID] == runID {
                    let msg = (error as? VoiceServiceError)?.message ?? error.localizedDescription
                    self.states[serviceID] = Self.stoppedState(record, ran: target, failure: msg)
                }
            }
            if self.activeRunIDs[serviceID] == runID {
                self.pendingRuns.remove(serviceID)
                self.tasks.removeValue(forKey: serviceID)
                self.activeRunIDs.removeValue(forKey: serviceID)
            }
        }
    }

    func pauseDownload(serviceID: String) {
        tasks[serviceID]?.cancel()
    }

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
        let dirs = [VoicePreferences.custom.modelsDir(for: serviceID), VoicePreferences.custom.pendingUpdate(for: serviceID)?.modelsDir].compactMap { $0 }
        guard let previousTask else {
            dirs.forEach(VoiceModelDownloader.clearModels(in:))
            states[serviceID] = Self.inspect(record)
            return
        }
        let clearRunID = UUID()
        activeRunIDs[serviceID] = clearRunID

        tasks[serviceID] = Task {
            await previousTask.value
            guard self.activeRunIDs[serviceID] == clearRunID else { return }
            dirs.forEach(VoiceModelDownloader.clearModels(in:))
            self.states[serviceID] = Self.inspect(record)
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
