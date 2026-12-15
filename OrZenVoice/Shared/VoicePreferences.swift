import Foundation
import OrZenVoiceCore

/// One user-imported custom voice recognition service with isolated fields, Keychain secrets,
/// persistent storage, and on-device model files.
struct VoiceCustomServiceRecord: Codable, Sendable, Equatable, Identifiable {
    var id: String
    var manifest: VoiceCustomManifest
    var fields: [String: String]
    var createdAt: Date
    var hasSourceURL: Bool

    enum CodingKeys: String, CodingKey {
        case id, manifest, fields, createdAt, hasSourceURL
    }

    init(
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

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        manifest = try c.decode(VoiceCustomManifest.self, forKey: .manifest)
        fields = try c.decodeIfPresent([String: String].self, forKey: .fields) ?? [:]
        createdAt = try c.decodeIfPresent(Date.self, forKey: .createdAt) ?? Date()
        hasSourceURL = try c.decodeIfPresent(Bool.self, forKey: .hasSourceURL) ?? false
    }
}

struct VoiceCustomUpdateResult: Sendable {
    let record: VoiceCustomServiceRecord
    let modelsChanged: Bool
}

/// This device's voice input settings: mode (`builtIn` by default), OpenAI-compatible settings,
/// a list of user-imported custom services (each with isolated fields, Keychain secrets, storage,
/// and model directory), and send-on-release.
enum VoicePreferences {
    static let sendsKey = "orzen.voice.sends"
    static let modeKey = "orzen.voice.mode"
    static let openAIBaseURLKey = "orzen.voice.openai.baseURL"
    static let openAIModelKey = "orzen.voice.openai.model"
    static let openAILanguageKey = "orzen.voice.openai.language"

    // Legacy single-service keys migrated automatically on first load.
    private static let legacyCustomManifestKey = "orzen.voice.custom.manifest"
    private static let legacyCustomServiceIDKey = "orzen.voice.custom.serviceID"
    private static let legacyCustomFieldsKey = "orzen.voice.custom.fields"

    private static let openAIKeychainAccount = "openai.apiKey"
    private static let customKeychainPrefix = "custom."
    private static let customSourcePrefix = "custom-source."

    private struct Registry: Codable {
        var selectedID: String?
        var services: [VoiceCustomServiceRecord]
    }

    private static let lock = NSLock()

    /// The words are sent once spoken, rather than left in the field. Off unless chosen.
    static var sends: Bool { UserDefaults.standard.bool(forKey: sendsKey) }

    /// Selected recognition mode; defaults to Apple's on-device recognition when unset.
    static var mode: VoiceServiceMode {
        get {
            guard let raw = UserDefaults.standard.string(forKey: modeKey),
                  let parsed = VoiceServiceMode(rawValue: raw) else { return .builtIn }
            return parsed
        }
        set {
            UserDefaults.standard.set(newValue.rawValue, forKey: modeKey)
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "语音识别设置已更改"))
            if newValue == .builtIn {
                AppleOnDeviceSpeech.prewarm()
            }
        }
    }

    // MARK: OpenAI Format

    static var openAIBaseURL: String {
        get { UserDefaults.standard.string(forKey: openAIBaseURLKey) ?? "" }
        set { UserDefaults.standard.set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: openAIBaseURLKey) }
    }

    static var openAIModel: String {
        get { UserDefaults.standard.string(forKey: openAIModelKey) ?? "" }
        set { UserDefaults.standard.set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: openAIModelKey) }
    }

    static var openAILanguage: String {
        get { UserDefaults.standard.string(forKey: openAILanguageKey) ?? "" }
        set { UserDefaults.standard.set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: openAILanguageKey) }
    }

    static var openAIAPIKey: String {
        get { Keychain.voice.read(openAIKeychainAccount) ?? "" }
        set {
            let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard trimmed != openAIAPIKey else { return }
            if trimmed.isEmpty {
                Keychain.voice.remove(openAIKeychainAccount)
            } else {
                Keychain.voice.write(trimmed, for: openAIKeychainAccount)
            }
        }
    }

    static var openAIConfig: VoiceOpenAIConfig {
        VoiceOpenAIConfig(baseURL: openAIBaseURL, apiKey: openAIAPIKey, model: openAIModel, language: openAILanguage)
    }

    // MARK: Multi Custom Services

    private static var voiceFolder: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("\(Identity.appFolder)/Voice", isDirectory: true)
    }

    private static var registryURL: URL {
        voiceFolder.appendingPathComponent("services.json")
    }

    private static var servicesFolder: URL {
        voiceFolder.appendingPathComponent("services", isDirectory: true)
    }

    static func serviceDirectory(for id: String) -> URL {
        servicesFolder.appendingPathComponent(sanitizedServiceID(id), isDirectory: true)
    }

    static func serviceScriptURL(for id: String) -> URL {
        serviceDirectory(for: id).appendingPathComponent("service.js")
    }

    static func customStateStore(for id: String) -> VoiceFileStateStore {
        VoiceFileStateStore(fileURL: serviceDirectory(for: id).appendingPathComponent("state.json"))
    }

    static func customModelsDir(for id: String) -> URL {
        serviceDirectory(for: id).appendingPathComponent("models", isDirectory: true)
    }

    static func customSource(for id: String) -> String? {
        try? String(contentsOf: serviceScriptURL(for: id), encoding: .utf8)
    }

    /// Reads the private remote source URL stored in Keychain for a URL-imported service.
    static func customSourceURL(for id: String) -> String? {
        guard let raw = Keychain.voice.read(customSourceAccount(serviceID: id))?
            .trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    static func customServices() -> [VoiceCustomServiceRecord] {
        lock.withLock { loadRegistryLocked().services }
    }

    static func selectedCustomServiceID() -> String? {
        lock.withLock { loadRegistryLocked().selectedID }
    }

    static func selectedCustomService() -> VoiceCustomServiceRecord? {
        lock.withLock {
            let reg = loadRegistryLocked()
            if let sid = reg.selectedID, let match = reg.services.first(where: { $0.id == sid }) {
                return match
            }
            return reg.services.first
        }
    }

    static func selectCustomService(id: String) {
        let changed = lock.withLock { () -> Bool in
            var reg = loadRegistryLocked()
            guard reg.services.contains(where: { $0.id == id }), reg.selectedID != id else { return false }
            reg.selectedID = id
            saveRegistryLocked(reg)
            return true
        }
        if changed {
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "已切换自定义识别服务"))
        }
    }

    @discardableResult
    /// `select`: make it the service in use. A link import that finishes after the user picked
    /// another service passes false, so the next hold goes where the user chose.
    static func importCustom(source: String, sourceURL: String? = nil, select: Bool = true) throws -> VoiceCustomServiceRecord {
        let manifest = try VoiceCustomRuntime.inspect(source: source)
        let trimmedSourceURL = sourceURL?.trimmingCharacters(in: .whitespacesAndNewlines)
        var record = VoiceCustomServiceRecord(manifest: manifest)
        let dir = serviceDirectory(for: record.id)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        do {
            try Data(source.utf8).write(to: serviceScriptURL(for: record.id), options: .atomic)
        } catch {
            try? FileManager.default.removeItem(at: dir)
            throw error
        }

        let storedRecord: VoiceCustomServiceRecord = try lock.withLock {
            var reg = loadRegistryLocked()
            // Remove any orphan Keychain secrets left from a previous app install whose service
            // record no longer exists, while keeping secrets belonging to all active services intact.
            pruneOrphanedCustomSecretsLocked(validIDs: Set(reg.services.map { sanitizedServiceID($0.id) }))
            var storedSourceURL = false
            if let trimmedSourceURL, !trimmedSourceURL.isEmpty {
                storedSourceURL = Keychain.voice.write(trimmedSourceURL, for: customSourceAccount(serviceID: record.id))
                record.hasSourceURL = storedSourceURL
            }
            reg.services.append(record)
            if select || reg.selectedID == nil { reg.selectedID = record.id }
            do {
                try saveRegistryStrictLocked(reg)
            } catch {
                if storedSourceURL {
                    Keychain.voice.remove(customSourceAccount(serviceID: record.id))
                }
                try? FileManager.default.removeItem(at: dir)
                throw error
            }
            return record
        }
        // The next hold opens the selected script anyway; a hold in progress finishes first.
        VoiceCustomRuntime.shared.teardownWhenIdle()
        return storedRecord
    }

    /// Validates `source` and atomically replaces an existing custom service's script and manifest
    /// while preserving all user-filled fields, Keychain secrets, persistent storage, and source URL.
    /// Throws before touching disk when validation fails so the previous script keeps working intact.
    @discardableResult
    static func updateCustom(id: String, source: String) throws -> VoiceCustomUpdateResult {
        let manifest = try VoiceCustomRuntime.inspect(source: source)
        let outcome: (record: VoiceCustomServiceRecord, modelsChanged: Bool, replaced: Bool) = try lock.withLock {
            var reg = loadRegistryLocked()
            guard let idx = reg.services.firstIndex(where: { $0.id == id }) else {
                throw VoiceServiceError("该自定义识别服务已被移除")
            }
            let oldRecord = reg.services[idx]
            let dir = serviceDirectory(for: id)
            let scriptURL = serviceScriptURL(for: id)
            let previousScript = try? Data(contentsOf: scriptURL)
            if previousScript == Data(source.utf8) { return (oldRecord, false, false) }
            // The old script read again: a manifest stored before `prepareDigest` existed has none.
            let oldManifest = previousScript.flatMap { String(data: $0, encoding: .utf8) }
                .flatMap { try? VoiceCustomRuntime.inspect(source: $0) } ?? oldRecord.manifest
            let modelsChanged = VoiceModelDownloader.modelsNeedRefresh(from: oldManifest, to: manifest)

            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try Data(source.utf8).write(to: scriptURL, options: .atomic)

            var updated = oldRecord
            updated.manifest = manifest
            reg.services[idx] = updated
            do {
                try saveRegistryStrictLocked(reg)
            } catch {
                if let previousScript {
                    try? previousScript.write(to: scriptURL, options: .atomic)
                }
                throw error
            }
            return (updated, modelsChanged, true)
        }
        // The next hold opens the new script; a hold in progress finishes with the old one.
        if outcome.replaced { VoiceCustomRuntime.shared.teardownWhenIdle() }
        return VoiceCustomUpdateResult(record: outcome.record, modelsChanged: outcome.modelsChanged)
    }

    static func removeCustomService(id: String) {
        let wasSelected = lock.withLock { () -> Bool in
            var reg = loadRegistryLocked()
            let selectedBefore = reg.selectedID
            reg.services.removeAll { $0.id == id }
            if reg.selectedID == id {
                reg.selectedID = reg.services.first?.id
            }
            saveRegistryLocked(reg)
            removeSecrets(forServiceID: id)
            try? FileManager.default.removeItem(at: serviceDirectory(for: id))
            return selectedBefore == id
        }
        if wasSelected {
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "自定义识别服务已移除"))
        }
    }

    /// Re-deletes a removed service's directory once any cancelled extraction/prepare worker has stopped.
    static func deleteServiceDirectoryIfRemoved(id: String) {
        lock.withLock {
            let reg = loadRegistryLocked()
            guard !reg.services.contains(where: { $0.id == id }) else { return }
            try? FileManager.default.removeItem(at: serviceDirectory(for: id))
        }
    }

    /// Marks an existing service's `models/` directory excluded from iCloud / Time Machine backups.
    static func excludeModelsFromBackup(serviceID: String) {
        let dir = customModelsDir(for: serviceID)
        if FileManager.default.fileExists(atPath: dir.path) {
            VoiceModelDownloader.excludeFromBackup(dir)
        }
    }

    /// Removes orphaned service directories left behind if the app was terminated during service removal.
    static func pruneOrphanedServiceDirectories(excludingActive activeIDs: Set<String>) {
        lock.withLock {
            let reg = loadRegistryLocked()
            var keep = Set(reg.services.map { sanitizedServiceID($0.id) })
            for id in activeIDs { keep.insert(sanitizedServiceID(id)) }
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

    static func customFieldValue(serviceID: String, field: VoiceFieldSpec) -> String {
        if field.type == .secret {
            return Keychain.voice.read(customSecretAccount(serviceID: serviceID, key: field.key)) ?? ""
        }
        return lock.withLock {
            let reg = loadRegistryLocked()
            guard let record = reg.services.first(where: { $0.id == serviceID }) else {
                return field.defaultValue ?? ""
            }
            return record.fields[field.key] ?? field.defaultValue ?? ""
        }
    }

    static func setCustomFieldValue(_ value: String, serviceID: String, field: VoiceFieldSpec) {
        var didChange = false
        if field.type == .secret {
            let account = customSecretAccount(serviceID: serviceID, key: field.key)
            let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
            let current = Keychain.voice.read(account) ?? ""
            if trimmed != current {
                didChange = true
                if trimmed.isEmpty {
                    Keychain.voice.remove(account)
                } else {
                    Keychain.voice.write(trimmed, for: account)
                }
            }
        } else {
            didChange = lock.withLock { () -> Bool in
                var reg = loadRegistryLocked()
                guard let idx = reg.services.firstIndex(where: { $0.id == serviceID }) else { return false }
                guard reg.services[idx].fields[field.key] != value else { return false }
                reg.services[idx].fields[field.key] = value
                saveRegistryLocked(reg)
                return true
            }
        }
        if didChange, selectedCustomServiceID() == serviceID {
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "语音识别设置已更改"))
        }
    }

    static func resolvedCustomConfig(for record: VoiceCustomServiceRecord) -> [String: String] {
        var out: [String: String] = [:]
        for field in record.manifest.fields {
            out[field.key] = customFieldValue(serviceID: record.id, field: field)
        }
        return out
    }

    // MARK: Registry Persistence & Legacy Migration

    private static func loadRegistryLocked() -> Registry {
        let fm = FileManager.default
        if let data = try? Data(contentsOf: registryURL),
           var reg = try? JSONDecoder().decode(Registry.self, from: data) {
            let valid = reg.services.filter { fm.fileExists(atPath: serviceScriptURL(for: $0.id).path) }
            if valid.count != reg.services.count {
                reg.services = valid
                if let sid = reg.selectedID, !valid.contains(where: { $0.id == sid }) {
                    reg.selectedID = valid.first?.id
                }
                pruneOrphanedCustomSecretsLocked(validIDs: Set(valid.map { sanitizedServiceID($0.id) }))
                saveRegistryLocked(reg)
            }
            if reg.selectedID == nil, let first = reg.services.first {
                reg.selectedID = first.id
            }
            return reg
        }
        // Migrate single-service storage from earlier builds if present.
        let legacyScript = voiceFolder.appendingPathComponent("custom-service.js")
        let legacyState = voiceFolder.appendingPathComponent("custom-state.json")
        if let oldID = UserDefaults.standard.string(forKey: legacyCustomServiceIDKey), !oldID.isEmpty,
           let manifestData = UserDefaults.standard.data(forKey: legacyCustomManifestKey),
           let manifest = try? JSONDecoder().decode(VoiceCustomManifest.self, from: manifestData),
           fm.fileExists(atPath: legacyScript.path) {
            let fields = UserDefaults.standard.dictionary(forKey: legacyCustomFieldsKey) as? [String: String] ?? [:]
            let migrated = VoiceCustomServiceRecord(id: sanitizedServiceID(oldID), manifest: manifest, fields: fields)
            let dir = serviceDirectory(for: migrated.id)
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let newScript = serviceScriptURL(for: migrated.id)
            if !fm.fileExists(atPath: newScript.path) {
                try? fm.moveItem(at: legacyScript, to: newScript)
            }
            let newState = dir.appendingPathComponent("state.json")
            if fm.fileExists(atPath: legacyState.path), !fm.fileExists(atPath: newState.path) {
                try? fm.moveItem(at: legacyState, to: newState)
            }
            UserDefaults.standard.removeObject(forKey: legacyCustomServiceIDKey)
            UserDefaults.standard.removeObject(forKey: legacyCustomManifestKey)
            UserDefaults.standard.removeObject(forKey: legacyCustomFieldsKey)
            let reg = Registry(selectedID: migrated.id, services: [migrated])
            saveRegistryLocked(reg)
            return reg
        }
        return Registry(selectedID: nil, services: [])
    }

    private static func saveRegistryLocked(_ registry: Registry) {
        do {
            try saveRegistryStrictLocked(registry)
        } catch {
            // Non-fatal; in-memory changes stay consistent for the current session.
        }
    }

    private static func saveRegistryStrictLocked(_ registry: Registry) throws {
        try FileManager.default.createDirectory(at: voiceFolder, withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(registry)
        try data.write(to: registryURL, options: .atomic)
    }

    private static func removeSecrets(forServiceID serviceID: String) {
        let safeID = sanitizedServiceID(serviceID)
        let prefix = "\(customKeychainPrefix)\(safeID)."
        for account in Keychain.voice.accounts() where account.hasPrefix(prefix) {
            Keychain.voice.remove(account)
        }
        Keychain.voice.remove(customSourceAccount(serviceID: serviceID))
    }

    private static func pruneOrphanedCustomSecretsLocked(validIDs: Set<String>) {
        for account in Keychain.voice.accounts() {
            if account.hasPrefix(customKeychainPrefix) {
                let remainder = account.dropFirst(customKeychainPrefix.count)
                guard let dot = remainder.firstIndex(of: ".") else {
                    Keychain.voice.remove(account)
                    continue
                }
                let ownerID = String(remainder[..<dot])
                if !validIDs.contains(ownerID) {
                    Keychain.voice.remove(account)
                }
            } else if account.hasPrefix(customSourcePrefix) {
                let ownerID = String(account.dropFirst(customSourcePrefix.count))
                if !validIDs.contains(ownerID) {
                    Keychain.voice.remove(account)
                }
            }
        }
    }

    private static func customSecretAccount(serviceID: String, key: String) -> String {
        "\(customKeychainPrefix)\(sanitizedServiceID(serviceID)).\(key)"
    }

    private static func customSourceAccount(serviceID: String) -> String {
        "\(customSourcePrefix)\(sanitizedServiceID(serviceID))"
    }

    private static func sanitizedServiceID(_ raw: String) -> String {
        let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-")
        let filtered = String(raw.unicodeScalars.filter { allowed.contains($0) })
        return filtered.isEmpty ? "invalid" : filtered
    }
}
