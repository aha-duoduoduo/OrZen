import Foundation
import OrZenVoiceCore
import Testing

/// Secrets in memory, as the Keychain keeps them.
final class MemorySecrets: VoiceSecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: String] = [:]
    private var _failReads = false
    private var _failWrites = false
    private var _failRemovals = false

    var failReads: Bool {
        get { lock.withLock { _failReads } }
        set { lock.withLock { _failReads = newValue } }
    }

    var failWrites: Bool {
        get { lock.withLock { _failWrites } }
        set { lock.withLock { _failWrites = newValue } }
    }

    var failRemovals: Bool {
        get { lock.withLock { _failRemovals } }
        set { lock.withLock { _failRemovals = newValue } }
    }

    func readSecret(_ account: String) -> VoiceSecretRead {
        lock.withLock {
            guard !_failReads else { return .failed }
            if let value = items[account] { return .value(value) }
            return .missing
        }
    }
    func write(_ value: String, for account: String) -> Bool {
        lock.withLock {
            guard !_failWrites else { return false }
            items[account] = value
            return true
        }
    }
    @discardableResult
    func remove(_ account: String) -> Bool {
        lock.withLock {
            guard !_failRemovals else { return false }
            items[account] = nil
            return true
        }
    }
    func accounts() -> [String] { lock.withLock { Array(items.keys) } }
}

@Suite("VoiceSecrets")
struct VoiceSecretsTests {
    private static let script = """
    defineVoiceService({
      name: "清单测试",
      fields: [
        { key: "token", label: "令牌", type: "secret" },
        { key: "endpoint", label: "地址", type: "text", default: "https://a.example" }
      ],
      async start(ctx) { return { async finish() { return "" } } }
    });
    """

    private static func tempFolder() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-registry-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    private static func tempDefaults() -> (defaults: UserDefaults, cleanup: () -> Void) {
        let suite = "orzen.test.voice.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        return (defaults, { defaults.removePersistentDomain(forName: suite) })
    }

    /// A list that cannot be read (restored from a backup, cut short by power loss, written by a
    /// newer build) must not be taken for an empty one: that deleted every service's script,
    /// models and secrets, and the next import wrote the empty list over it.
    @Test func unreadableListKeepsServicesModelsAndSecrets() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)

        // Missing list is empty and readable.
        #expect(!registry.isUnreadable)
        #expect(registry.services().isEmpty)

        let record = try registry.importService(source: Self.script, sourceURL: "https://example.com/a.js")
        let token = try #require(record.manifest.fields.first { $0.key == "token" })
        _ = try registry.setFieldValue("abc", serviceID: record.id, field: token)
        let models = registry.modelsDir(for: record.id)
        try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
        try Data("weights".utf8).write(to: models.appendingPathComponent("model.onnx"))

        let unreadable = Data("{\"selectedID\": \"x\", \"services\": [{\"id\": 1".utf8)
        try unreadable.write(to: registry.listURL)
        let secretsBefore = Set(secrets.accounts())
        let serviceDirsBefore = try FileManager.default.contentsOfDirectory(atPath: folder.appendingPathComponent("services").path)

        #expect(registry.isUnreadable)
        if case .unreadable = registry.loadState() {} else { Issue.record("expected unreadable loadState") }
        #expect(registry.services().isEmpty)
        registry.pruneOrphanedServiceDirectories(excludingActive: [])
        registry.deleteServiceDirectoryIfRemoved(id: record.id)
        #expect(throws: VoiceSettingsError.listUnreadable) { try registry.importService(source: Self.script) }

        #expect(FileManager.default.fileExists(atPath: models.appendingPathComponent("model.onnx").path))
        #expect(FileManager.default.fileExists(atPath: registry.scriptURL(for: record.id).path))
        #expect(try Data(contentsOf: registry.listURL) == unreadable)
        #expect(Set(secrets.accounts()) == secretsBefore)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.appendingPathComponent("services").path) == serviceDirsBefore)
    }

    /// When `services.json` is missing entirely (e.g. partial backup restore or interrupted
    /// migration) while service folders remain on disk, it must not be mistaken for a fresh empty
    /// install: cleanup must pause and imports must refuse rather than wiping directories/secrets.
    @Test func missingListWithServiceDirectoriesIsUnreadable() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)

        let record = try registry.importService(source: Self.script, sourceURL: "https://example.com/a.js")
        let token = try #require(record.manifest.fields.first { $0.key == "token" })
        _ = try registry.setFieldValue("abc", serviceID: record.id, field: token)
        let models = registry.modelsDir(for: record.id)
        try FileManager.default.createDirectory(at: models, withIntermediateDirectories: true)
        try Data("weights".utf8).write(to: models.appendingPathComponent("model.onnx"))

        try FileManager.default.removeItem(at: registry.listURL)
        let secretsBefore = Set(secrets.accounts())
        let serviceDirsBefore = try FileManager.default.contentsOfDirectory(atPath: folder.appendingPathComponent("services").path)

        #expect(registry.isUnreadable)
        if case .unreadable = registry.loadState() {} else { Issue.record("expected unreadable loadState") }
        #expect(registry.services().isEmpty)
        registry.pruneOrphanedServiceDirectories(excludingActive: [])
        registry.deleteServiceDirectoryIfRemoved(id: record.id)
        #expect(throws: VoiceSettingsError.listUnreadable) { try registry.importService(source: Self.script) }

        #expect(FileManager.default.fileExists(atPath: models.appendingPathComponent("model.onnx").path))
        #expect(FileManager.default.fileExists(atPath: registry.scriptURL(for: record.id).path))
        #expect(!FileManager.default.fileExists(atPath: registry.listURL.path))
        #expect(Set(secrets.accounts()) == secretsBefore)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.appendingPathComponent("services").path) == serviceDirsBefore)
    }

    /// Migrating the legacy single custom service copies files first and removes the originals
    /// only after both the script copy and `services.json` write succeed.
    @Test func legacyMigrationKeepsOriginalsOnWriteFailureAndRetriesCleanly() throws {
        let folder = try Self.tempFolder()
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder.path)
            try? FileManager.default.removeItem(at: folder)
        }
        let fm = FileManager.default
        let legacyScript = folder.appendingPathComponent("custom-service.js")
        let legacyState = folder.appendingPathComponent("custom-state.json")
        try Data(Self.script.utf8).write(to: legacyScript)
        try Data("{\"cursor\":42}".utf8).write(to: legacyState)

        let manifest = try VoiceCustomRuntime.inspect(source: Self.script)
        let record = VoiceCustomServiceRecord(id: "legacy-svc", manifest: manifest, fields: ["endpoint": "https://kept.example"])
        let registry = VoiceServiceRegistry(folder: folder, secrets: MemorySecrets())

        // Pre-create writable `services/` while locking `folder` read-only so the script copy
        // succeeds and writing `services.json` fails.
        let servicesDir = folder.appendingPathComponent("services", isDirectory: true)
        try fm.createDirectory(at: servicesDir, withIntermediateDirectories: true)
        try fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: folder.path)
        #expect(throws: (any Error).self) {
            try registry.migrateLegacySingleService(record: record, legacyScript: legacyScript, legacyState: legacyState)
        }
        // While migration is still pending and unwritable, the list must stay unreadable rather
        // than falling back to an empty fresh install.
        #expect(registry.isUnreadable)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder.path)

        // Originals stay intact and no orphan directory was left behind in `services/`.
        #expect(fm.fileExists(atPath: legacyScript.path))
        #expect(fm.fileExists(atPath: legacyState.path))
        #expect(!fm.fileExists(atPath: registry.listURL.path))
        #expect((try fm.contentsOfDirectory(atPath: servicesDir.path)).filter { !$0.hasPrefix(".") }.isEmpty)

        // Once writable, migration finishes cleanly and removes the legacy files.
        #expect(try registry.migrateLegacySingleService(record: record, legacyScript: legacyScript, legacyState: legacyState))
        #expect(!registry.isUnreadable)
        #expect(!fm.fileExists(atPath: legacyScript.path))
        #expect(!fm.fileExists(atPath: legacyState.path))
        #expect(fm.fileExists(atPath: registry.listURL.path))
        #expect(registry.source(for: "legacy-svc") == Self.script)
        #expect(try Data(contentsOf: registry.serviceDirectory(for: "legacy-svc").appendingPathComponent("state.json")) == Data("{\"cursor\":42}".utf8))
        #expect(registry.services().map(\.id) == ["legacy-svc"])
        let endpoint = try #require(manifest.fields.first { $0.key == "endpoint" })
        #expect(registry.fieldValue(serviceID: "legacy-svc", field: endpoint) == "https://kept.example")
    }

    /// After a failed legacy migration, recovering disk space and directly importing another
    /// service must retry/preserve the legacy service and never prune the legacy service's secrets.
    @Test func directImportAfterFailedLegacyMigrationPreservesLegacyServiceAndSecrets() throws {
        let folder = try Self.tempFolder()
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder.path)
            try? FileManager.default.removeItem(at: folder)
        }
        let fm = FileManager.default
        let legacyScript = folder.appendingPathComponent("custom-service.js")
        let legacyState = folder.appendingPathComponent("custom-state.json")
        try Data(Self.script.utf8).write(to: legacyScript)
        try Data("{\"cursor\":7}".utf8).write(to: legacyState)

        let secrets = MemorySecrets()
        #expect(secrets.write("legacy-token", for: "custom.legacy-svc.token"))
        let manifest = try VoiceCustomRuntime.inspect(source: Self.script)
        let legacyRecord = VoiceCustomServiceRecord(id: "legacy-svc", manifest: manifest)
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)

        let servicesDir = folder.appendingPathComponent("services", isDirectory: true)
        try fm.createDirectory(at: servicesDir, withIntermediateDirectories: true)
        try fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: folder.path)
        let completionFlag = NSLock()
        nonisolated(unsafe) var completedCount = 0
        #expect(throws: (any Error).self) {
            try registry.migrateLegacySingleService(record: legacyRecord, legacyScript: legacyScript, legacyState: legacyState) {
                completionFlag.withLock { completedCount += 1 }
            }
        }
        #expect(completionFlag.withLock { completedCount } == 0)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder.path)

        // Even a fresh registry instance (e.g. before migration retries) must see the unmigrated
        // legacy script on disk and refuse to treat the folder as an empty fresh install.
        let freshRegistry = VoiceServiceRegistry(folder: folder, secrets: secrets)
        #expect(freshRegistry.isUnreadable)
        #expect(throws: VoiceSettingsError.listUnreadable) {
            try freshRegistry.importService(source: Self.script)
        }
        #expect(secrets.read("custom.legacy-svc.token") == "legacy-token")

        // On the instance with pending migration, once writable, directly importing another
        // service completes legacy migration first so both services and the legacy secret survive.
        let otherScript = """
        defineVoiceService({
          name: "新导入服务",
          fields: [],
          async start() { return { async finish() { return ""; } }; }
        });
        """
        let imported = try registry.importService(source: otherScript)
        #expect(completionFlag.withLock { completedCount } == 1)
        #expect(secrets.read("custom.legacy-svc.token") == "legacy-token")
        #expect(Set(registry.services().map(\.id)) == Set(["legacy-svc", imported.id]))
        #expect(!fm.fileExists(atPath: legacyScript.path))
    }

    /// Legacy migration may reuse an existing target file only when its contents are identical;
    /// when script or state differs, it must abort without deleting or overwriting either copy.
    @Test func legacyMigrationRefusesConflictingTargetAndReusesIdenticalCopy() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let fm = FileManager.default
        let legacyScript = folder.appendingPathComponent("custom-service.js")
        let legacyState = folder.appendingPathComponent("custom-state.json")
        try Data(Self.script.utf8).write(to: legacyScript)
        try Data("{\"cursor\":42}".utf8).write(to: legacyState)

        let manifest = try VoiceCustomRuntime.inspect(source: Self.script)
        let record = VoiceCustomServiceRecord(id: "legacy-svc", manifest: manifest)
        let registry = VoiceServiceRegistry(folder: folder, secrets: MemorySecrets())
        let targetDir = registry.serviceDirectory(for: record.id)
        try fm.createDirectory(at: targetDir, withIntermediateDirectories: true)
        let targetScript = registry.scriptURL(for: record.id)
        let targetState = targetDir.appendingPathComponent("state.json")

        // Pre-existing target state with different content must abort and keep both copies.
        try Data("{\"cursor\":999}".utf8).write(to: targetState)
        #expect(throws: VoiceSettingsError.listUnreadable) {
            try registry.migrateLegacySingleService(record: record, legacyScript: legacyScript, legacyState: legacyState)
        }
        #expect(fm.fileExists(atPath: legacyScript.path))
        #expect(try Data(contentsOf: legacyState) == Data("{\"cursor\":42}".utf8))
        #expect(try Data(contentsOf: targetState) == Data("{\"cursor\":999}".utf8))
        #expect(!fm.fileExists(atPath: registry.listURL.path))

        // Pre-existing target script with different content must also abort and keep both copies.
        try Data("{\"cursor\":42}".utf8).write(to: targetState)
        try Data("// different script".utf8).write(to: targetScript)
        #expect(throws: VoiceSettingsError.listUnreadable) {
            try registry.migrateLegacySingleService(record: record, legacyScript: legacyScript, legacyState: legacyState)
        }
        #expect(try Data(contentsOf: legacyScript) == Data(Self.script.utf8))
        #expect(try Data(contentsOf: targetScript) == Data("// different script".utf8))
        #expect(!fm.fileExists(atPath: registry.listURL.path))

        // Identical target script and state copies may be reused cleanly.
        try Data(Self.script.utf8).write(to: targetScript)
        try Data("{\"cursor\":42}".utf8).write(to: targetState)
        #expect(try registry.migrateLegacySingleService(record: record, legacyScript: legacyScript, legacyState: legacyState))
        #expect(!fm.fileExists(atPath: legacyScript.path))
        #expect(!fm.fileExists(atPath: legacyState.path))
        #expect(try Data(contentsOf: targetState) == Data("{\"cursor\":42}".utf8))
        #expect(registry.services().map(\.id) == ["legacy-svc"])
    }

    /// Upgrading from builds that kept one global OpenAI key (`openai.apiKey`) moves that key to
    /// the saved endpoint on first read, deletes the legacy item once written, and keeps other
    /// endpoints isolated afterwards.
    @Test func legacyOpenAIKeyMigratesOnceToSavedAddress() throws {
        let (defaults1, cleanup1) = Self.tempDefaults()
        defer { cleanup1() }
        let secrets = MemorySecrets()
        #expect(secrets.write("sk-legacy", for: "openai.apiKey"))
        let keys = VoiceOpenAIKeys(secrets: secrets, defaults: defaults1)

        #expect(keys.key(for: "https://first.example/v1") == "sk-legacy")
        #expect(secrets.read("openai.apiKey") == nil)
        #expect(keys.key(for: "https://second.example/v1") == "")
        #expect(keys.key(for: "https://first.example/v1/") == "sk-legacy")

        // If writing the per-address key fails, keep the legacy entry untouched without leaking to
        // another address even after switching URL and restarting, then complete migration on A.
        let (retryDefaults, cleanupRetry) = Self.tempDefaults()
        defer { cleanupRetry() }
        let retrySecrets = MemorySecrets()
        #expect(retrySecrets.write("sk-retry", for: "openai.apiKey"))
        retrySecrets.failWrites = true
        let retryKeys = VoiceOpenAIKeys(secrets: retrySecrets, defaults: retryDefaults)
        #expect(retryKeys.key(for: "https://a.example/v1") == "sk-retry")
        #expect(retrySecrets.read("openai.apiKey") == "sk-retry")
        #expect(retryKeys.key(for: "https://b.example/v1") == "")

        retrySecrets.failWrites = false
        // Simulate app restart after URL changed to B: B must NOT claim A's legacy key.
        let restartedAfterFail = VoiceOpenAIKeys(secrets: retrySecrets, defaults: retryDefaults)
        #expect(restartedAfterFail.key(for: "https://b.example/v1") == "")
        #expect(restartedAfterFail.key(for: "https://a.example/v1") == "sk-retry")
        #expect(retrySecrets.read("openai.apiKey") == nil)
        #expect(restartedAfterFail.key(for: "https://b.example/v1") == "")

        // Even when Keychain is completely locked during a URL change before first read, binding
        // the old address before saving the new URL keeps the legacy key bound to A across restart.
        let (lockedDefaults, cleanupLocked) = Self.tempDefaults()
        defer { cleanupLocked() }
        let lockedSecrets = MemorySecrets()
        #expect(lockedSecrets.write("sk-locked", for: "openai.apiKey"))
        lockedSecrets.failReads = true
        lockedSecrets.failWrites = true
        let lockedKeys = VoiceOpenAIKeys(secrets: lockedSecrets, defaults: lockedDefaults)
        lockedKeys.bindLegacyOwner(for: "https://a.example/v1")
        lockedSecrets.failReads = false
        lockedSecrets.failWrites = false
        let unlockedKeys = VoiceOpenAIKeys(secrets: lockedSecrets, defaults: lockedDefaults)
        #expect(unlockedKeys.key(for: "https://b.example/v1") == "")
        #expect(unlockedKeys.key(for: "https://a.example/v1") == "sk-locked")

        // Even if deleting the legacy item fails after writing the scoped copy, a new endpoint
        // must still stay isolated and never receive the migrated key.
        let (stickyDefaults, cleanupSticky) = Self.tempDefaults()
        defer { cleanupSticky() }
        let stickySecrets = MemorySecrets()
        #expect(stickySecrets.write("sk-sticky", for: "openai.apiKey"))
        stickySecrets.failRemovals = true
        let stickyKeys = VoiceOpenAIKeys(secrets: stickySecrets, defaults: stickyDefaults)
        #expect(stickyKeys.key(for: "https://a.example/v1") == "sk-sticky")
        #expect(stickyKeys.key(for: "https://b.example/v1") == "")
        // Across a fresh instance (simulating app restart), the scoped key still blocks migration to B.
        let restartedKeys = VoiceOpenAIKeys(secrets: stickySecrets, defaults: stickyDefaults)
        #expect(restartedKeys.key(for: "https://b.example/v1") == "")
        #expect(restartedKeys.key(for: "https://a.example/v1") == "sk-sticky")
    }

    /// Clearing a stored secret must report failure when Keychain deletion fails instead of
    /// silently claiming success while the old secret stays behind.
    @Test func secretRemovalFailureThrowsNotSaved() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let (defaults, cleanup) = Self.tempDefaults()
        defer { cleanup() }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)
        let record = try registry.importService(source: Self.script)
        let token = try #require(record.manifest.fields.first { $0.key == "token" })
        _ = try registry.setFieldValue("old-secret", serviceID: record.id, field: token)

        let keys = VoiceOpenAIKeys(secrets: secrets, defaults: defaults)
        try keys.setKey("sk-keep", for: "https://first.example/v1")

        secrets.failRemovals = true
        #expect(throws: VoiceSettingsError.notSaved) {
            _ = try registry.setFieldValue("", serviceID: record.id, field: token)
        }
        #expect(registry.fieldValue(serviceID: record.id, field: token) == "old-secret")

        #expect(throws: VoiceSettingsError.notSaved) {
            try keys.setKey("", for: "https://first.example/v1")
        }
        #expect(keys.key(for: "https://first.example/v1") == "sk-keep")

        secrets.failRemovals = false
        _ = try registry.setFieldValue("", serviceID: record.id, field: token)
        #expect(registry.fieldValue(serviceID: record.id, field: token) == "")
        try keys.setKey("", for: "https://first.example/v1")
        #expect(keys.key(for: "https://first.example/v1") == "")
    }

    /// Clearing a secret when Keychain reads ALSO fail must report failure instead of seeing an
    /// empty read and falsely claiming the secret was already cleared; meanwhile an empty box from
    /// an unreadable load must not delete the stored secret when flushed.
    @Test func secretClearWhenReadAndRemoveFailThrowsAndLoadFailureDoesNotDelete() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let (defaults, cleanup) = Self.tempDefaults()
        defer { cleanup() }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)
        let record = try registry.importService(source: Self.script)
        let token = try #require(record.manifest.fields.first { $0.key == "token" })
        _ = try registry.setFieldValue("old-secret", serviceID: record.id, field: token)

        let keys = VoiceOpenAIKeys(secrets: secrets, defaults: defaults)
        try keys.setKey("sk-keep", for: "https://first.example/v1")

        var editor = VoiceCustomFieldEditor()
        editor.reload(services: registry.services(), selected: record, in: registry)
        #expect(editor.values["token"] == "old-secret")

        // Keychain stops reading AND deleting after the user already loaded the settings.
        secrets.failReads = true
        secrets.failRemovals = true
        #expect(throws: VoiceSettingsError.notSaved) {
            _ = try registry.setFieldValue("", serviceID: record.id, field: token)
        }
        #expect(throws: VoiceSettingsError.notSaved) {
            try keys.setKey("", for: "https://first.example/v1")
        }
        let editorClear = editor.save("", field: token, of: record, in: registry) { _ in "设置没有保存" }
        #expect(!editorClear.saved)
        #expect(editor.firstError(in: registry.services(), selected: record) == "令牌：设置没有保存")

        // Recover Keychain: both original secrets must still be intact.
        secrets.failReads = false
        secrets.failRemovals = false
        #expect(registry.fieldValue(serviceID: record.id, field: token) == "old-secret")
        #expect(keys.key(for: "https://first.example/v1") == "sk-keep")

        // A fresh editor loaded while Keychain reads fail must NOT delete the stored secret on flush.
        secrets.failReads = true
        var coldEditor = VoiceCustomFieldEditor()
        coldEditor.reload(services: registry.services(), selected: record, in: registry)
        #expect(coldEditor.values["token"] == "")
        secrets.failReads = false
        let coldFlush = coldEditor.flush(for: record, in: registry) { _ in "设置没有保存" }
        #expect(coldFlush.saved)
        #expect(!coldFlush.changed)
        #expect(registry.fieldValue(serviceID: record.id, field: token) == "old-secret")
    }

    /// Updating a service script that changes a field from `secret` to `text` must drop any
    /// unsaved secret draft so it never appears in a plain field or gets written into services.json.
    @Test func scriptUpdateChangingSecretFieldToTextDropsUnsavedSecretDraft() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)
        let record = try registry.importService(source: Self.script)
        let token = try #require(record.manifest.fields.first { $0.key == "token" })

        var editor = VoiceCustomFieldEditor()
        editor.reload(services: registry.services(), selected: record, in: registry)

        secrets.failWrites = true
        let failed = editor.save("top-secret-draft", field: token, of: record, in: registry) { _ in "设置没有保存" }
        #expect(!failed.saved)
        #expect(editor.values["token"] == "top-secret-draft")

        // Update script: `token` is now a plain text field instead of a secret.
        let plainScript = """
        defineVoiceService({
          name: "清单测试",
          fields: [
            { key: "token", label: "令牌", type: "text", default: "public-default" },
            { key: "endpoint", label: "地址", type: "text", default: "https://a.example" }
          ],
          async start(ctx) { return { async finish() { return "" } } }
        });
        """
        let updated = try registry.update(id: record.id, source: plainScript).record
        editor.reload(services: registry.services(), selected: updated, in: registry)

        #expect(editor.values["token"] == "public-default")
        #expect(editor.firstError(in: registry.services(), selected: updated) == nil)
        let flushed = editor.flush(for: updated, in: registry) { _ in "设置没有保存" }
        #expect(flushed.saved)
        let listText = try String(contentsOf: registry.listURL, encoding: .utf8)
        #expect(!listText.contains("top-secret-draft"))
    }

    /// Saving a plain field must not clear a secret field's failure, and switching services/modes
    /// or reloading must keep unsaved input and errors until that field succeeds or is reverted.
    @Test func fieldEditorKeepsPerFieldErrorsAndUnsavedValuesAcrossSavesAndSwitches() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)
        let secondScript = """
        defineVoiceService({
          name: "第二服务",
          fields: [
            { key: "region", label: "区域", type: "text", default: "cn" }
          ],
          async start(ctx) { return { async finish() { return "" } } }
        });
        """
        let svc1 = try registry.importService(source: Self.script)
        let svc2 = try registry.importService(source: secondScript, select: false)
        let token = try #require(svc1.manifest.fields.first { $0.key == "token" })
        let endpoint = try #require(svc1.manifest.fields.first { $0.key == "endpoint" })
        _ = try registry.setFieldValue("old-secret", serviceID: svc1.id, field: token)

        let formatError: (Error) -> String = { err in
            switch err {
            case VoiceSettingsError.notSaved: "设置没有保存"
            default: err.localizedDescription
            }
        }

        var editor = VoiceCustomFieldEditor()
        editor.reload(services: registry.services(), selected: svc1, in: registry)
        #expect(editor.values["token"] == "old-secret")
        #expect(editor.values["endpoint"] == "https://a.example")

        // 1. Secret field fails to save -> keeps unsaved input and records error.
        secrets.failWrites = true
        let tokenFail = editor.save("new-secret", field: token, of: svc1, in: registry, formatError: formatError)
        #expect(!tokenFail.saved)
        #expect(editor.values["token"] == "new-secret")
        #expect(editor.error(forField: "token", serviceID: svc1.id) == "设置没有保存")
        #expect(editor.firstError(in: registry.services(), selected: svc1) == "令牌：设置没有保存")
        #expect(registry.fieldValue(serviceID: svc1.id, field: token) == "old-secret")

        // 2. Plain text field saves cleanly -> MUST NOT clear the secret field's error or unsaved input.
        let endpointOk = editor.save("https://b.example", field: endpoint, of: svc1, in: registry, formatError: formatError)
        #expect(endpointOk.saved)
        #expect(endpointOk.changed)
        #expect(registry.fieldValue(serviceID: svc1.id, field: endpoint) == "https://b.example")
        #expect(editor.values["token"] == "new-secret")
        #expect(editor.error(forField: "token", serviceID: svc1.id) == "设置没有保存")
        #expect(editor.firstError(in: registry.services(), selected: svc1) == "令牌：设置没有保存")

        // 3. Batch flush with both a failing secret and a changed plain field preserves the failure.
        editor.values["endpoint"] = "https://c.example"
        let batch = editor.flush(for: svc1, in: registry, formatError: formatError)
        #expect(!batch.saved)
        #expect(batch.changed)
        #expect(registry.fieldValue(serviceID: svc1.id, field: endpoint) == "https://c.example")
        #expect(editor.values["token"] == "new-secret")
        #expect(editor.error(forField: "token", serviceID: svc1.id) == "设置没有保存")

        // 4. Switching away to another mode / reloading keeps unsaved input and error.
        editor.reload(services: registry.services(), selected: svc1, in: registry)
        #expect(editor.values["token"] == "new-secret")
        #expect(editor.values["endpoint"] == "https://c.example")
        #expect(editor.firstError(in: registry.services(), selected: svc1) == "令牌：设置没有保存")

        // 5. Switching to svc2 and returning to svc1 preserves svc1's unsaved input and error.
        editor.reload(services: registry.services(), selected: svc2, in: registry)
        #expect(editor.values["region"] == "cn")
        #expect(editor.firstError(in: registry.services(), selected: svc2) == "清单测试 · 令牌：设置没有保存")

        editor.reload(services: registry.services(), selected: svc1, in: registry)
        #expect(editor.values["token"] == "new-secret")
        #expect(editor.firstError(in: registry.services(), selected: svc1) == "令牌：设置没有保存")

        // 6. Reverting the failed field to its stored value clears that field's error.
        let reverted = editor.save("old-secret", field: token, of: svc1, in: registry, formatError: formatError)
        #expect(reverted.saved)
        #expect(!reverted.changed)
        #expect(editor.error(forField: "token", serviceID: svc1.id) == nil)
        #expect(editor.firstError(in: registry.services(), selected: svc1) == nil)

        // 7. Clearing a secret field when deletion fails keeps empty draft and error across reload,
        // then clears once deletion succeeds.
        secrets.failWrites = false
        secrets.failRemovals = true
        let clearFail = editor.save("", field: token, of: svc1, in: registry, formatError: formatError)
        #expect(!clearFail.saved)
        #expect(editor.values["token"] == "")
        #expect(editor.firstError(in: registry.services(), selected: svc1) == "令牌：设置没有保存")
        editor.reload(services: registry.services(), selected: svc1, in: registry)
        #expect(editor.values["token"] == "")
        #expect(editor.firstError(in: registry.services(), selected: svc1) == "令牌：设置没有保存")

        secrets.failRemovals = false
        let clearOk = editor.flush(for: svc1, in: registry, formatError: formatError)
        #expect(clearOk.saved)
        #expect(clearOk.changed)
        #expect(registry.fieldValue(serviceID: svc1.id, field: token) == "")
        #expect(editor.firstError(in: registry.services(), selected: svc1) == nil)
    }

    /// The key typed for one address must stay with that endpoint and never leak to another.
    @Test func openAIKeyStaysWithItsAddress() throws {
        let (defaults, cleanup) = Self.tempDefaults()
        defer { cleanup() }
        let secrets = MemorySecrets()
        let keys = VoiceOpenAIKeys(secrets: secrets, defaults: defaults)
        try keys.setKey("sk-first", for: "https://first.example/v1")
        #expect(keys.key(for: "https://second.example/v1") == "")
        #expect(keys.key(for: "https://first.example/v1/") == "sk-first")
        #expect(keys.key(for: "https://FIRST.EXAMPLE:443/v1/audio/transcriptions") == "sk-first")

        // Different path prefixes on the same gateway host stay isolated.
        try keys.setKey("sk-gw-a", for: "https://gateway.example/a/v1")
        #expect(keys.key(for: "https://gateway.example/b/v1") == "")
        #expect(keys.key(for: "https://gateway.example/a/v1/") == "sk-gw-a")

        // Empty address maps to the default OpenAI endpoint.
        try keys.setKey("sk-default", for: "")
        #expect(keys.key(for: VoiceOpenAIConfig.defaultBaseURL) == "sk-default")
        #expect(keys.key(for: "https://first.example/v1") == "sk-first")

        // Keychain write failure surfaces an error instead of succeeding silently.
        secrets.failWrites = true
        #expect(throws: VoiceSettingsError.notSaved) {
            try keys.setKey("sk-unsaved", for: "https://third.example/v1")
        }
        #expect(keys.key(for: "https://third.example/v1") == "")
    }

    /// Setting writes that fail on disk or in the Keychain must throw and leave stored values unchanged.
    @Test func fieldWriteFailureThrowsAndLeavesStoredValueUnchanged() throws {
        let folder = try Self.tempFolder()
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder.path)
            try? FileManager.default.removeItem(at: folder)
        }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)
        let record = try registry.importService(source: Self.script)
        let token = try #require(record.manifest.fields.first { $0.key == "token" })
        let endpoint = try #require(record.manifest.fields.first { $0.key == "endpoint" })

        _ = try registry.setFieldValue("old-secret", serviceID: record.id, field: token)
        secrets.failWrites = true
        #expect(throws: VoiceSettingsError.notSaved) {
            _ = try registry.setFieldValue("new-secret", serviceID: record.id, field: token)
        }
        #expect(registry.fieldValue(serviceID: record.id, field: token) == "old-secret")

        // Make the registry folder read-only so atomic write of services.json fails.
        _ = try registry.setFieldValue("https://saved.example", serviceID: record.id, field: endpoint)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: folder.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder.path) }
        #expect(throws: (any Error).self) {
            _ = try registry.setFieldValue("https://unsaved.example", serviceID: record.id, field: endpoint)
        }
        #expect(registry.fieldValue(serviceID: record.id, field: endpoint) == "https://saved.example")
    }

    /// A required choice field without an explicit default resolves to its first option for both
    /// settings UI and recognition config.
    @Test func requiredChoiceWithoutDefaultResolvesToFirstOption() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let registry = VoiceServiceRegistry(folder: folder, secrets: MemorySecrets())
        let choiceScript = """
        defineVoiceService({
          name: "必选下拉测试",
          fields: [
            { key: "lang", label: "语言", type: "choice", required: true, choices: ["zh", "en"] },
            { key: "mode", label: "模式", type: "choice", required: true, default: "fast", choices: ["accurate", "fast"] }
          ],
          async start() { return { async finish() { return ""; } }; }
        });
        """
        let record = try registry.importService(source: choiceScript)
        let lang = try #require(record.manifest.fields.first { $0.key == "lang" })
        let mode = try #require(record.manifest.fields.first { $0.key == "mode" })

        #expect(registry.fieldValue(serviceID: record.id, field: lang) == "zh")
        #expect(registry.fieldValue(serviceID: record.id, field: mode) == "fast")
        let config = registry.resolvedConfig(for: record)
        #expect(config["lang"] == "zh")
        #expect(config["mode"] == "fast")

        // Empty or obsolete stored choice falls back consistently to the first valid choice.
        #expect(VoiceServiceRegistry.effectiveFieldValue(stored: "", field: lang) == "zh")
        #expect(VoiceServiceRegistry.effectiveFieldValue(stored: "removed-option", field: lang) == "zh")
        #expect(VoiceServiceRegistry.effectiveFieldValue(stored: "en", field: lang) == "en")
    }
}
