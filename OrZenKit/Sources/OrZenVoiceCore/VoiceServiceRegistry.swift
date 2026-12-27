import Foundation

public struct VoiceCustomServiceRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var manifest: VoiceCustomManifest
    public var fields: [String: String]
    public var createdAt: Date
    public var hasSourceURL: Bool
    /// An update fetched whose models differ: the models' signature, its script and models in
    /// `update-<signature>/` beside the version in use, until they are ready.
    public var pendingModels: String?

    enum CodingKeys: String, CodingKey {
        case id, manifest, fields, createdAt, hasSourceURL, pendingModels
    }

    public init(
        id: String = UUID().uuidString.lowercased(),
        manifest: VoiceCustomManifest,
        fields: [String: String] = [:],
        createdAt: Date = Date(),
        hasSourceURL: Bool = false
    ) {
        self.id = id
        self.manifest = manifest
        self.fields = fields
        self.createdAt = createdAt
        self.hasSourceURL = hasSourceURL
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        manifest = try c.decode(VoiceCustomManifest.self, forKey: .manifest)
        fields = try c.decodeIfPresent([String: String].self, forKey: .fields) ?? [:]
        createdAt = try c.decodeIfPresent(Date.self, forKey: .createdAt) ?? Date()
        hasSourceURL = try c.decodeIfPresent(Bool.self, forKey: .hasSourceURL) ?? false
        pendingModels = try c.decodeIfPresent(String.self, forKey: .pendingModels)
    }
}

public struct VoiceCustomUpdateResult: Sendable {
    public let record: VoiceCustomServiceRecord
    /// The models differ from those of the version in use.
    public let modelsChanged: Bool
    /// Its models are to be downloaded before it is used; the version in use stays until then.
    public let staged: Bool
}

/// An update waiting for its models: the script, manifest and stored state that replace the
/// service's once `modelsDir` is ready. Its state starts as a copy of the service's, so what its
/// preparing writes never reaches the version in use.
public struct VoicePendingUpdate: Sendable {
    public let source: String
    public let manifest: VoiceCustomManifest
    public let modelsDir: URL
    public let storage: VoiceFileStateStore
}

public final class VoiceServiceRegistry: @unchecked Sendable {
    public struct Contents: Codable, Sendable {
        public var selectedID: String?
        public var services: [VoiceCustomServiceRecord]

        public init(selectedID: String?, services: [VoiceCustomServiceRecord]) {
            self.selectedID = selectedID
            self.services = services
        }
    }

    private static let secretPrefix = "custom."
    private static let sourcePrefix = "custom-source."

    public let folder: URL
    private let secrets: any VoiceSecretStore
    private let lock = NSLock()

    public init(folder: URL, secrets: any VoiceSecretStore) {
        self.folder = folder
        self.secrets = secrets
    }

    public var listURL: URL { folder.appendingPathComponent("services.json") }
    private var servicesFolder: URL { folder.appendingPathComponent("services", isDirectory: true) }

    public func serviceDirectory(for id: String) -> URL {
        servicesFolder.appendingPathComponent(Self.sanitizedID(id), isDirectory: true)
    }

    public func scriptURL(for id: String) -> URL {
        serviceDirectory(for: id).appendingPathComponent("service.js")
    }

    public func stateStore(for id: String) -> VoiceFileStateStore {
        VoiceFileStateStore(fileURL: serviceDirectory(for: id).appendingPathComponent("state.json"))
    }

    public func modelsDir(for id: String) -> URL {
        serviceDirectory(for: id).appendingPathComponent("models", isDirectory: true)
    }

    public func source(for id: String) -> String? {
        try? String(contentsOf: scriptURL(for: id), encoding: .utf8)
    }

    /// The script last fetched or imported: the staged one while its models are awaited, else the one in use.
    public func latestScript(for id: String) -> Data? {
        let pending = lock.withLock { (try? loadLocked())?.services.first { $0.id == id }?.pendingModels }
        let staged = pending.map { updateDirectory(for: id, signature: $0).appendingPathComponent("service.js") }
        return staged.flatMap { try? Data(contentsOf: $0) } ?? (try? Data(contentsOf: scriptURL(for: id)))
    }

    /// A directory per signature: models of an update replaced while they were downloading never
    /// mix with those of the next one, even if the app quits before the last download stops.
    private func updateDirectory(for id: String, signature: String) -> URL {
        serviceDirectory(for: id).appendingPathComponent("update-\(signature.prefix(16))", isDirectory: true)
    }

    public func pendingUpdate(for id: String) -> VoicePendingUpdate? {
        guard let signature = lock.withLock({ (try? loadLocked())?.services.first(where: { $0.id == id })?.pendingModels }) else { return nil }
        let dir = updateDirectory(for: id, signature: signature)
        guard let source = try? String(contentsOf: dir.appendingPathComponent("service.js"), encoding: .utf8),
              let manifest = try? VoiceCustomRuntime.inspect(source: source) else { return nil }
        return VoicePendingUpdate(
            source: source, manifest: manifest,
            modelsDir: dir.appendingPathComponent("models", isDirectory: true),
            storage: VoiceFileStateStore(fileURL: dir.appendingPathComponent("state.json"))
        )
    }

    public func sourceURL(for id: String) -> String? {
        guard let raw = secrets.read(Self.sourceAccount(id))?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    public enum LoadState: Sendable {
        case loaded(Contents)
        case unreadable
    }

    public func loadState() -> LoadState {
        lock.withLock {
            do { return .loaded(try loadLocked()) }
            catch { return .unreadable }
        }
    }

    /// The list is there but cannot be read: it reads as empty, and nothing is written, cleaned
    /// up or deleted until it can be read again.
    public var isUnreadable: Bool {
        if case .unreadable = loadState() { return true }
        return false
    }

    public func services() -> [VoiceCustomServiceRecord] {
        lock.withLock { (try? loadLocked())?.services ?? [] }
    }

    public func selectedID() -> String? {
        lock.withLock { (try? loadLocked())?.selectedID }
    }

    public func selected() -> VoiceCustomServiceRecord? {
        lock.withLock {
            guard let reg = try? loadLocked() else { return nil }
            if let sid = reg.selectedID, let match = reg.services.first(where: { $0.id == sid }) {
                return match
            }
            return reg.services.first
        }
    }

    public func select(id: String) throws -> Bool {
        try lock.withLock { () -> Bool in
            var reg = try loadLocked()
            guard reg.services.contains(where: { $0.id == id }), reg.selectedID != id else { return false }
            reg.selectedID = id
            try saveLocked(reg)
            return true
        }
    }

    /// `select`: make it the service in use. A link import that finishes after the user picked
    /// another service passes false, so the next hold goes where the user chose.
    @discardableResult
    public func importService(source: String, sourceURL: String? = nil, select: Bool = true) throws -> VoiceCustomServiceRecord {
        let manifest = try VoiceCustomRuntime.inspect(source: source)
        let trimmedSourceURL = sourceURL?.trimmingCharacters(in: .whitespacesAndNewlines)
        var record = VoiceCustomServiceRecord(manifest: manifest)
        let dir = serviceDirectory(for: record.id)

        let stored: VoiceCustomServiceRecord = try lock.withLock {
            var next = try loadLocked()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            do {
                try Data(source.utf8).write(to: scriptURL(for: record.id), options: .atomic)
            } catch {
                try? FileManager.default.removeItem(at: dir)
                throw error
            }
            var storedSourceURL = false
            if let trimmedSourceURL, !trimmedSourceURL.isEmpty {
                storedSourceURL = secrets.write(trimmedSourceURL, for: Self.sourceAccount(record.id))
                record.hasSourceURL = storedSourceURL
            }
            next.services.append(record)
            if select || next.selectedID == nil { next.selectedID = record.id }
            do {
                try saveLocked(next)
            } catch {
                if storedSourceURL { _ = secrets.remove(Self.sourceAccount(record.id)) }
                try? FileManager.default.removeItem(at: dir)
                throw error
            }
            pruneOrphanedSecretsLocked(validIDs: Set(next.services.map { Self.sanitizedID($0.id) }))
            return record
        }
        VoiceCustomRuntime.shared.teardownWhenIdle()
        return stored
    }

    /// Validates `source` (throwing before touching disk, so the version in use keeps working) and
    /// puts it in place of the service's script and manifest, keeping its fields, secrets, storage
    /// and source link. One whose models differ from those in use is staged instead: the version
    /// in use, its models with it, stays until `finishUpdate` once the new models are ready.
    @discardableResult
    public func update(id: String, source: String) throws -> VoiceCustomUpdateResult {
        let manifest = try VoiceCustomRuntime.inspect(source: source)
        let outcome: (result: VoiceCustomUpdateResult, replaced: Bool) = try lock.withLock {
            var reg = try loadLocked()
            guard let idx = reg.services.firstIndex(where: { $0.id == id }) else {
                throw VoiceServiceError("该自定义识别服务已被移除")
            }
            let oldRecord = reg.services[idx]
            let script = scriptURL(for: id)
            let previousScript = try? Data(contentsOf: script)
            let oldManifest = previousScript.flatMap { String(data: $0, encoding: .utf8) }
                .flatMap { try? VoiceCustomRuntime.inspect(source: $0) } ?? oldRecord.manifest
            let modelsChanged = previousScript != Data(source.utf8)
                && VoiceModelDownloader.modelsNeedRefresh(from: oldManifest, to: manifest)
            var updated = oldRecord

            if modelsChanged, !manifest.models.isEmpty, !oldManifest.models.isEmpty {
                let signature = VoiceModelDownloader.manifestSignature(for: manifest)
                let dir = updateDirectory(for: id, signature: signature)
                let fm = FileManager.default
                try fm.createDirectory(at: dir, withIntermediateDirectories: true)
                let state = dir.appendingPathComponent("state.json"), stateInUse = serviceDirectory(for: id).appendingPathComponent("state.json")
                if !fm.fileExists(atPath: state.path), fm.fileExists(atPath: stateInUse.path) {
                    try fm.copyItem(at: stateInUse, to: state)
                }
                try Data(source.utf8).write(to: dir.appendingPathComponent("service.js"), options: .atomic)
                updated.pendingModels = signature
                if updated != oldRecord {
                    reg.services[idx] = updated
                    try saveLocked(reg)
                }
                return (VoiceCustomUpdateResult(record: updated, modelsChanged: true, staged: true), false)
            }

            updated.pendingModels = nil
            if previousScript == Data(source.utf8) {
                // The script went in and the list was not written (the app gone, the disk full).
                updated.manifest = manifest
                if updated != oldRecord {
                    reg.services[idx] = updated
                    try saveLocked(reg)
                }
                return (VoiceCustomUpdateResult(record: updated, modelsChanged: false, staged: false), false)
            }
            try FileManager.default.createDirectory(at: serviceDirectory(for: id), withIntermediateDirectories: true)
            try Data(source.utf8).write(to: script, options: .atomic)
            updated.manifest = manifest
            reg.services[idx] = updated
            do {
                try saveLocked(reg)
            } catch {
                if let previousScript { try? previousScript.write(to: script, options: .atomic) }
                throw error
            }
            return (VoiceCustomUpdateResult(record: updated, modelsChanged: modelsChanged, staged: false), true)
        }
        if outcome.replaced { VoiceCustomRuntime.shared.teardownWhenIdle() }
        return outcome.result
    }

    /// Puts a staged update in use once its models are ready: its models in place of the old
    /// ones, then its state and script, then the list. All but the list are renames, which a full
    /// disk lets through; the list unwritten, reading it next finishes the update (`decodeListDataLocked`).
    /// Interrupted after the models moved, the next call finds them ready where the old ones were
    /// and does the rest. Nil while not ready.
    /// Not while the service listens: `VoiceCustomRuntime.replaceWhenIdle`.
    @discardableResult
    public func finishUpdate(id: String) throws -> VoiceCustomServiceRecord? {
        guard let pending = pendingUpdate(for: id) else { return nil }
        let signature = VoiceModelDownloader.manifestSignature(for: pending.manifest)
        let finished: VoiceCustomServiceRecord? = try lock.withLock {
            var reg = try loadLocked()
            guard let idx = reg.services.firstIndex(where: { $0.id == id }), reg.services[idx].pendingModels == signature else { return nil }
            let fm = FileManager.default
            let active = modelsDir(for: id)
            if !VoiceModelDownloader.isActive(modelsDir: pending.modelsDir),
               VoiceModelDownloader.inspectState(manifest: pending.manifest, modelsDir: pending.modelsDir).isReady {
                if fm.fileExists(atPath: active.path) {
                    try fm.moveItem(at: active, to: serviceDirectory(for: id).appendingPathComponent(".retired-\(UUID().uuidString)", isDirectory: true))
                }
                try fm.moveItem(at: pending.modelsDir, to: active)
            } else if !VoiceModelDownloader.inspectState(manifest: pending.manifest, modelsDir: active).isReady {
                return nil
            }
            let dir = updateDirectory(for: id, signature: signature)
            let state = dir.appendingPathComponent("state.json")
            if fm.fileExists(atPath: state.path),
               rename(state.path, serviceDirectory(for: id).appendingPathComponent("state.json").path) != 0 {
                throw CocoaError(.fileWriteUnknown)
            }
            if rename(dir.appendingPathComponent("service.js").path, scriptURL(for: id).path) != 0 {
                throw CocoaError(.fileWriteUnknown)
            }
            var updated = reg.services[idx]
            updated.manifest = pending.manifest
            updated.pendingModels = nil
            reg.services[idx] = updated
            try saveLocked(reg)
            removeUpdateLeftoversLocked(id: id, keep: nil)
            return updated
        }
        if finished != nil { VoiceCustomRuntime.shared.teardownWhenIdle() }
        return finished
    }

    /// Old models put aside by `finishUpdate` once no update is under way, and the directories of
    /// updates replaced or dropped, unless a download is still running in them.
    public func removeUpdateLeftovers(id: String) {
        lock.withLock {
            guard let reg = try? loadLocked(), let record = reg.services.first(where: { $0.id == id }) else { return }
            removeUpdateLeftoversLocked(id: id, keep: record.pendingModels)
        }
    }

    private func removeUpdateLeftoversLocked(id: String, keep signature: String?) {
        let fm = FileManager.default
        let dir = serviceDirectory(for: id)
        let kept = signature.map { updateDirectory(for: id, signature: $0).lastPathComponent }
        guard let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        for item in items {
            let name = item.lastPathComponent
            if name.hasPrefix(".retired-") {
                if signature == nil { try? fm.removeItem(at: item) }
            } else if name.hasPrefix("update-"), name != kept,
                      !VoiceModelDownloader.isActive(modelsDir: item.appendingPathComponent("models", isDirectory: true)) {
                try? fm.removeItem(at: item)
            }
        }
    }

    public func remove(id: String) throws -> Bool {
        try lock.withLock { () -> Bool in
            var reg = try loadLocked()
            let selectedBefore = reg.selectedID
            reg.services.removeAll { $0.id == id }
            if reg.selectedID == id { reg.selectedID = reg.services.first?.id }
            try saveLocked(reg)
            removeSecrets(forServiceID: id)
            try? FileManager.default.removeItem(at: serviceDirectory(for: id))
            return selectedBefore == id
        }
    }

    public func deleteServiceDirectoryIfRemoved(id: String) {
        lock.withLock {
            guard let reg = try? loadLocked(), !reg.services.contains(where: { $0.id == id }) else { return }
            try? FileManager.default.removeItem(at: serviceDirectory(for: id))
        }
    }

    public func excludeModelsFromBackup(serviceID: String) {
        let dir = modelsDir(for: serviceID)
        if FileManager.default.fileExists(atPath: dir.path) {
            VoiceModelDownloader.excludeFromBackup(dir)
        }
    }

    public func pruneOrphanedServiceDirectories(excludingActive activeIDs: Set<String>) {
        lock.withLock {
            guard let reg = try? loadLocked() else { return }
            var keep = Set(reg.services.map { Self.sanitizedID($0.id) })
            for id in activeIDs { keep.insert(Self.sanitizedID(id)) }
            let fm = FileManager.default
            guard let items = try? fm.contentsOfDirectory(at: servicesFolder, includingPropertiesForKeys: nil) else { return }
            for item in items {
                let name = item.lastPathComponent
                guard !name.hasPrefix("."), !keep.contains(name) else { continue }
                let modelsDir = item.appendingPathComponent("models", isDirectory: true)
                if VoiceModelDownloader.isActive(modelsDir: modelsDir) { continue }
                try? fm.removeItem(at: item)
            }
        }
    }

    public static func effectiveFieldValue(stored: String?, field: VoiceFieldSpec) -> String {
        let raw = stored ?? field.defaultValue
        if field.type == .choice {
            if let raw, !raw.isEmpty, field.choices.contains(where: { $0.value == raw }) {
                return raw
            }
            if let def = field.defaultValue, !def.isEmpty, field.choices.contains(where: { $0.value == def }) {
                return def
            }
            return field.choices.first?.value ?? raw ?? ""
        }
        return raw ?? ""
    }

    public func fieldRead(serviceID: String, field: VoiceFieldSpec) -> VoiceSecretRead {
        if field.type == .secret {
            return secrets.readSecret(Self.secretAccount(serviceID, field.key))
        }
        return .value(fieldValue(serviceID: serviceID, field: field))
    }

    public func fieldValue(serviceID: String, field: VoiceFieldSpec) -> String {
        if field.type == .secret {
            return secrets.read(Self.secretAccount(serviceID, field.key)) ?? ""
        }
        return lock.withLock {
            let stored = (try? loadLocked())?.services.first(where: { $0.id == serviceID })?.fields[field.key]
            return Self.effectiveFieldValue(stored: stored, field: field)
        }
    }

    public func setFieldValue(_ value: String, serviceID: String, field: VoiceFieldSpec) throws -> Bool {
        if field.type == .secret {
            let account = Self.secretAccount(serviceID, field.key)
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            let existing = secrets.readSecret(account)
            if case .value(let current) = existing, trimmed == current { return false }
            if case .missing = existing, trimmed.isEmpty { return false }
            if trimmed.isEmpty {
                guard secrets.remove(account) else { throw VoiceSettingsError.notSaved }
            } else if !secrets.write(trimmed, for: account) {
                throw VoiceSettingsError.notSaved
            }
            return true
        }
        return try lock.withLock { () -> Bool in
            var reg = try loadLocked()
            guard let idx = reg.services.firstIndex(where: { $0.id == serviceID }) else { return false }
            guard reg.services[idx].fields[field.key] != value else { return false }
            reg.services[idx].fields[field.key] = value
            try saveLocked(reg)
            return true
        }
    }

    public func resolvedConfig(for record: VoiceCustomServiceRecord) -> [String: String] {
        var out: [String: String] = [:]
        for field in record.manifest.fields {
            out[field.key] = fieldValue(serviceID: record.id, field: field)
        }
        return out
    }

    private func loadLocked() throws -> Contents {
        let data: Data
        do {
            data = try Data(contentsOf: listURL)
        } catch let error as NSError where
            (error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError) ||
            (error.domain == NSPOSIXErrorDomain && error.code == Int(ENOENT))
        {
            if hasExistingServiceEntriesLocked() {
                throw VoiceSettingsError.listUnreadable
            }
            return Contents(selectedID: nil, services: [])
        } catch {
            throw VoiceSettingsError.listUnreadable
        }
        return try decodeListDataLocked(data)
    }

    private func decodeListDataLocked(_ data: Data) throws -> Contents {
        guard var reg = try? JSONDecoder().decode(Contents.self, from: data) else {
            throw VoiceSettingsError.listUnreadable
        }
        let fm = FileManager.default
        let valid = reg.services.filter { fm.fileExists(atPath: scriptURL(for: $0.id).path) }
        if valid.count != reg.services.count {
            reg.services = valid
            if let sid = reg.selectedID, !valid.contains(where: { $0.id == sid }) {
                reg.selectedID = valid.first?.id
            }
            pruneOrphanedSecretsLocked(validIDs: Set(valid.map { Self.sanitizedID($0.id) }))
            try? saveLocked(reg)
        }
        if reg.selectedID == nil, let first = reg.services.first {
            reg.selectedID = first.id
        }
        var finished = false
        for index in reg.services.indices {
            let record = reg.services[index]
            // An update whose script went in, the list then not written (the disk full).
            guard let signature = record.pendingModels,
                  !fm.fileExists(atPath: updateDirectory(for: record.id, signature: signature).appendingPathComponent("service.js").path),
                  let source = try? String(contentsOf: scriptURL(for: record.id), encoding: .utf8),
                  let manifest = try? VoiceCustomRuntime.inspect(source: source),
                  VoiceModelDownloader.manifestSignature(for: manifest) == signature else { continue }
            reg.services[index].manifest = manifest
            reg.services[index].pendingModels = nil
            finished = true
        }
        if finished { try? saveLocked(reg) }
        return reg
    }

    private func hasExistingServiceEntriesLocked() -> Bool {
        let fm = FileManager.default
        guard fm.fileExists(atPath: servicesFolder.path) else { return false }
        guard let entries = try? fm.contentsOfDirectory(atPath: servicesFolder.path) else { return true }
        return entries.contains { !$0.hasPrefix(".") }
    }

    private func saveLocked(_ reg: Contents) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try JSONEncoder().encode(reg).write(to: listURL, options: .atomic)
    }

    private func removeSecrets(forServiceID serviceID: String) {
        let prefix = "\(Self.secretPrefix)\(Self.sanitizedID(serviceID))."
        for account in secrets.accounts() where account.hasPrefix(prefix) {
            secrets.remove(account)
        }
        secrets.remove(Self.sourceAccount(serviceID))
    }

    private func pruneOrphanedSecretsLocked(validIDs: Set<String>) {
        for account in secrets.accounts() {
            if account.hasPrefix(Self.secretPrefix) {
                let remainder = account.dropFirst(Self.secretPrefix.count)
                guard let dot = remainder.firstIndex(of: ".") else {
                    secrets.remove(account)
                    continue
                }
                if !validIDs.contains(String(remainder[..<dot])) { secrets.remove(account) }
            } else if account.hasPrefix(Self.sourcePrefix) {
                if !validIDs.contains(String(account.dropFirst(Self.sourcePrefix.count))) { secrets.remove(account) }
            }
        }
    }

    private static func secretAccount(_ serviceID: String, _ key: String) -> String {
        "\(secretPrefix)\(sanitizedID(serviceID)).\(key)"
    }

    private static func sourceAccount(_ serviceID: String) -> String {
        "\(sourcePrefix)\(sanitizedID(serviceID))"
    }

    public static func sanitizedID(_ raw: String) -> String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-")
        let filtered = String(raw.unicodeScalars.filter { allowed.contains($0) })
        return filtered.isEmpty ? "invalid" : filtered
    }
}
