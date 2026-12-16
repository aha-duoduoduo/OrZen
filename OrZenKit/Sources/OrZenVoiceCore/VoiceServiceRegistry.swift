import Foundation

/// One user-imported custom voice recognition service with isolated fields, secrets, persistent
/// storage, and on-device model files.
public struct VoiceCustomServiceRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var manifest: VoiceCustomManifest
    public var fields: [String: String]
    public var createdAt: Date
    public var hasSourceURL: Bool

    enum CodingKeys: String, CodingKey {
        case id, manifest, fields, createdAt, hasSourceURL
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
    }
}

public struct VoiceCustomUpdateResult: Sendable {
    public let record: VoiceCustomServiceRecord
    public let modelsChanged: Bool
}

/// The imported custom services of this device: their list (`services.json` in `folder`), one
/// folder each under `services/` (script, state, models), and their secrets and source links.
public final class VoiceServiceRegistry: @unchecked Sendable {
    public struct Contents: Codable, Sendable {
        public var selectedID: String?
        public var services: [VoiceCustomServiceRecord]

        public init(selectedID: String?, services: [VoiceCustomServiceRecord]) {
            self.selectedID = selectedID
            self.services = services
        }
    }

    private struct PendingLegacy {
        let record: VoiceCustomServiceRecord
        let legacyScript: URL
        let legacyState: URL?
        let onComplete: (@Sendable () -> Void)?
    }

    private static let secretPrefix = "custom."
    private static let sourcePrefix = "custom-source."

    public let folder: URL
    private let secrets: any VoiceSecretStore
    private let lock = NSLock()
    private var pendingLegacy: PendingLegacy?

    public init(folder: URL, secrets: any VoiceSecretStore) {
        self.folder = folder
        self.secrets = secrets
    }

    public var listURL: URL { folder.appendingPathComponent("services.json") }
    private var servicesFolder: URL { folder.appendingPathComponent("services", isDirectory: true) }
    private var legacyScriptURL: URL { folder.appendingPathComponent("custom-service.js") }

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

    /// The private remote source link of a service imported from one.
    public func sourceURL(for id: String) -> String? {
        guard let raw = secrets.read(Self.sourceAccount(id))?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    public enum LoadState: Sendable {
        case loaded(Contents)
        case unreadable
    }

    /// Reads the list once, separating "no list yet" (`.loaded` empty) from a list on disk that
    /// could not be read or decoded (`.unreadable`).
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

    /// Whether the service in use changed.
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
            // Secrets left by an earlier install whose services are gone; the listed ones stay.
            pruneOrphanedSecretsLocked(validIDs: Set(next.services.map { Self.sanitizedID($0.id) }))
            return record
        }
        // The next hold opens the selected script anyway; a hold in progress finishes first.
        VoiceCustomRuntime.shared.teardownWhenIdle()
        return stored
    }

    /// Validates `source` and atomically replaces an existing service's script and manifest while
    /// keeping its fields, secrets, storage and source link. Throws before touching disk when
    /// validation fails, so the previous script keeps working.
    @discardableResult
    public func update(id: String, source: String) throws -> VoiceCustomUpdateResult {
        let manifest = try VoiceCustomRuntime.inspect(source: source)
        let outcome: (record: VoiceCustomServiceRecord, modelsChanged: Bool, replaced: Bool) = try lock.withLock {
            var reg = try loadLocked()
            guard let idx = reg.services.firstIndex(where: { $0.id == id }) else {
                throw VoiceServiceError("该自定义识别服务已被移除")
            }
            let oldRecord = reg.services[idx]
            let dir = serviceDirectory(for: id)
            let script = scriptURL(for: id)
            let previousScript = try? Data(contentsOf: script)
            if previousScript == Data(source.utf8) { return (oldRecord, false, false) }
            // The old script read again: a manifest stored before `prepareDigest` existed has none.
            let oldManifest = previousScript.flatMap { String(data: $0, encoding: .utf8) }
                .flatMap { try? VoiceCustomRuntime.inspect(source: $0) } ?? oldRecord.manifest
            let modelsChanged = VoiceModelDownloader.modelsNeedRefresh(from: oldManifest, to: manifest)

            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data(source.utf8).write(to: script, options: .atomic)

            var updated = oldRecord
            updated.manifest = manifest
            reg.services[idx] = updated
            do {
                try saveLocked(reg)
            } catch {
                if let previousScript { try? previousScript.write(to: script, options: .atomic) }
                throw error
            }
            return (updated, modelsChanged, true)
        }
        // The next hold opens the new script; a hold in progress finishes with the old one.
        if outcome.replaced { VoiceCustomRuntime.shared.teardownWhenIdle() }
        return VoiceCustomUpdateResult(record: outcome.record, modelsChanged: outcome.modelsChanged)
    }

    /// Whether it was the service in use.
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

    /// Deletes a removed service's directory again once a cancelled extraction or prepare worker
    /// has stopped.
    public func deleteServiceDirectoryIfRemoved(id: String) {
        lock.withLock {
            guard let reg = try? loadLocked(), !reg.services.contains(where: { $0.id == id }) else { return }
            try? FileManager.default.removeItem(at: serviceDirectory(for: id))
        }
    }

    /// Keeps an existing service's `models/` out of iCloud and Time Machine backups.
    public func excludeModelsFromBackup(serviceID: String) {
        let dir = modelsDir(for: serviceID)
        if FileManager.default.fileExists(atPath: dir.path) {
            VoiceModelDownloader.excludeFromBackup(dir)
        }
    }

    /// Removes service directories left behind when the app ended during a removal.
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

    /// The effective value of a non-secret field used by settings and recognition alike: a choice
    /// with no explicit default falls back to its first option.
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

    /// Whether the stored value changed.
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

    /// Migrates a service kept by the earlier single-service layout into `services/<id>/` and
    /// `services.json`. Copies first, verifies any pre-existing target file has identical content,
    /// and deletes the originals only after both the new copies and `services.json` are written.
    /// If migration fails, it stays pending and retries before the next read or import so an empty
    /// list is never created over the unmigrated service.
    @discardableResult
    public func migrateLegacySingleService(
        record: VoiceCustomServiceRecord,
        legacyScript: URL,
        legacyState: URL? = nil,
        onComplete: (@Sendable () -> Void)? = nil
    ) throws -> Bool {
        let pending = PendingLegacy(record: record, legacyScript: legacyScript, legacyState: legacyState, onComplete: onComplete)
        let migrated: Bool = try lock.withLock {
            do {
                let didMigrate = try migrateLegacyLocked(pending)
                pendingLegacy = nil
                return didMigrate
            } catch {
                pendingLegacy = pending
                throw error
            }
        }
        if migrated { onComplete?() }
        return migrated
    }

    private func migrateLegacyLocked(_ pending: PendingLegacy) throws -> Bool {
        let fm = FileManager.default
        guard !fm.fileExists(atPath: listURL.path),
              fm.fileExists(atPath: pending.legacyScript.path) else { return false }
        let targetName = Self.sanitizedID(pending.record.id)
        if fm.fileExists(atPath: servicesFolder.path) {
            guard let entries = try? fm.contentsOfDirectory(atPath: servicesFolder.path) else {
                throw VoiceSettingsError.listUnreadable
            }
            if entries.contains(where: { !$0.hasPrefix(".") && $0 != targetName }) {
                throw VoiceSettingsError.listUnreadable
            }
        }
        let dir = serviceDirectory(for: pending.record.id)
        let newScript = scriptURL(for: pending.record.id)
        let newState = dir.appendingPathComponent("state.json")
        let dirExisted = fm.fileExists(atPath: dir.path)
        let scriptExisted = fm.fileExists(atPath: newScript.path)
        let stateExisted = fm.fileExists(atPath: newState.path)

        let legacyScriptData = try Data(contentsOf: pending.legacyScript)
        if scriptExisted {
            guard let existing = try? Data(contentsOf: newScript), existing == legacyScriptData else {
                throw VoiceSettingsError.listUnreadable
            }
        }
        var legacyStateData: Data?
        if let legacyState = pending.legacyState, fm.fileExists(atPath: legacyState.path) {
            let data = try Data(contentsOf: legacyState)
            legacyStateData = data
            if stateExisted {
                guard let existing = try? Data(contentsOf: newState), existing == data else {
                    throw VoiceSettingsError.listUnreadable
                }
            }
        }

        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            if !scriptExisted {
                try legacyScriptData.write(to: newScript, options: .atomic)
            }
            if let legacyStateData, !stateExisted {
                try legacyStateData.write(to: newState, options: .atomic)
            }
            try saveLocked(Contents(selectedID: pending.record.id, services: [pending.record]))
        } catch {
            if !dirExisted {
                try? fm.removeItem(at: dir)
            } else {
                if !scriptExisted { try? fm.removeItem(at: newScript) }
                if !stateExisted { try? fm.removeItem(at: newState) }
            }
            throw error
        }
        try? fm.removeItem(at: pending.legacyScript)
        if let legacyState = pending.legacyState, fm.fileExists(atPath: legacyState.path) {
            try? fm.removeItem(at: legacyState)
        }
        return true
    }

    // MARK: The list on disk

    /// First use (no list, no legacy script and no existing service folders) is an empty list;
    /// a pending migration retries first, and a missing list with existing data or an unreadable
    /// list throws.
    private func loadLocked() throws -> Contents {
        let data: Data
        do {
            data = try Data(contentsOf: listURL)
        } catch let error as NSError where
            (error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError) ||
            (error.domain == NSPOSIXErrorDomain && error.code == Int(ENOENT))
        {
            if let pending = pendingLegacy {
                let migrated: Bool
                do {
                    migrated = try migrateLegacyLocked(pending)
                    pendingLegacy = nil
                } catch {
                    throw VoiceSettingsError.listUnreadable
                }
                if migrated {
                    pending.onComplete?()
                    return try decodeListDataLocked(try Data(contentsOf: listURL))
                }
            }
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
        return reg
    }

    private func hasExistingServiceEntriesLocked() -> Bool {
        let fm = FileManager.default
        if fm.fileExists(atPath: legacyScriptURL.path) { return true }
        guard fm.fileExists(atPath: servicesFolder.path) else { return false }
        guard let entries = try? fm.contentsOfDirectory(atPath: servicesFolder.path) else { return true }
        return entries.contains { !$0.hasPrefix(".") }
    }

    private func saveLocked(_ reg: Contents) throws {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try JSONEncoder().encode(reg).write(to: listURL, options: .atomic)
    }

    // MARK: Secrets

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
