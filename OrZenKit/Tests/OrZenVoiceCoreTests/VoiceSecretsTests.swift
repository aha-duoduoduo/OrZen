import Foundation
import OrZenVoiceCore
import Testing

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

    /// A list that cannot be read (restored from a backup, cut short by power loss, written by a
    /// newer build) must not be taken for an empty one: that deleted every service's script,
    /// models and secrets, and the next import wrote the empty list over it.
    @Test func unreadableListKeepsServicesModelsAndSecrets() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)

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

    /// Clearing a secret when Keychain reads ALSO fail must report failure instead of seeing an
    /// empty read and falsely claiming the secret was already cleared; meanwhile an empty box from
    /// an unreadable load must not delete the stored secret when flushed.
    @Test func secretClearWhenReadAndRemoveFailThrowsAndLoadFailureDoesNotDelete() throws {
        let folder = try Self.tempFolder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let secrets = MemorySecrets()
        let registry = VoiceServiceRegistry(folder: folder, secrets: secrets)
        let record = try registry.importService(source: Self.script)
        let token = try #require(record.manifest.fields.first { $0.key == "token" })
        _ = try registry.setFieldValue("old-secret", serviceID: record.id, field: token)

        let keys = VoiceOpenAIKeys(secrets: secrets)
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

    /// The key typed for one address must stay with that endpoint and never leak to another.
    @Test func openAIKeyStaysWithItsAddress() throws {
        let secrets = MemorySecrets()
        let keys = VoiceOpenAIKeys(secrets: secrets)
        try keys.setKey("sk-first", for: "https://first.example/v1")
        #expect(keys.key(for: "https://second.example/v1") == "")
        #expect(keys.key(for: "https://first.example/v1/") == "sk-first")
        #expect(keys.key(for: "https://FIRST.EXAMPLE:443/v1/audio/transcriptions") == "sk-first")

        try keys.setKey("sk-gw-a", for: "https://gateway.example/a/v1")
        #expect(keys.key(for: "https://gateway.example/b/v1") == "")
        #expect(keys.key(for: "https://gateway.example/a/v1/") == "sk-gw-a")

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
}
