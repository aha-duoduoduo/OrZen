import CryptoKit
import Foundation
import OrZenVoiceCore
import Testing

/// Updating a custom service whose models changed (2026-12-15 review): the old models were deleted
/// as the new script went in, so a failed download left neither version usable; and the new
/// download resumed into the same folder, skipping files of the same name another version left.
@Suite struct VoiceUpdateTests {
    private struct Service {
        let registry: VoiceServiceRegistry
        let folder: URL
        let id: String
        var dir: URL { registry.serviceDirectory(for: id) }
        var models: URL { registry.modelsDir(for: id) }
        var storage: VoiceFileStateStore { registry.stateStore(for: id) }
        var record: VoiceCustomServiceRecord { registry.services().first { $0.id == id }! }
    }

    private static func script(_ said: String, port: UInt16, file: String, payload: Data, prepareFails: Bool = false, prepareWrites: String? = nil) -> String {
        let sha = SHA256.hash(data: payload).map { String(format: "%02x", $0) }.joined()
        var steps = prepareWrites.map { "ctx.storage.set(\"索引\", \"\($0)\");" } ?? ""
        if prepareFails { steps += " throw new Error(\"未完\");" }
        let prepare = steps.isEmpty ? "" : "async prepare(ctx) { \(steps) },"
        return """
        defineVoiceService({
          name: "更新测试",
          models: [{ id: "m", url: "http://127.0.0.1:\(port)/\(file)", path: "m.bin", size: \(payload.count), sha256: "\(sha)" }],
          \(prepare)
          async start() { return { finish() { return "\(said)"; } }; }
        });
        """
    }

    private static func download(_ pending: VoicePendingUpdate) async throws {
        try await download(pending.source, into: pending.modelsDir, storage: pending.storage)
    }

    private static func download(_ source: String, into dir: URL, storage: VoiceStateStore) async throws {
        try await VoiceModelDownloader.downloadAndPrepare(
            manifest: try VoiceCustomRuntime.inspect(source: source), source: source, config: [:],
            storage: storage, modelsDir: dir, onProgress: { _ in }
        )
    }

    private static func service(_ source: String, server: LocalRangeFileServer) async throws -> Service {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("orzen-update-\(UUID().uuidString)", isDirectory: true)
        let registry = VoiceServiceRegistry(folder: folder, secrets: MemorySecrets())
        let made = Service(registry: registry, folder: folder, id: try registry.importService(source: source).id)
        try await download(source, into: made.models, storage: made.storage)
        return made
    }

    private static func inUse(_ service: Service, is source: String, holding payload: Data) throws {
        #expect(service.registry.source(for: service.id) == source)
        #expect(service.record.manifest == (try VoiceCustomRuntime.inspect(source: source)))
        #expect(VoiceModelDownloader.inspectState(manifest: service.record.manifest, modelsDir: service.models).isReady)
        #expect(try Data(contentsOf: service.models.appendingPathComponent("m.bin")) == payload)
    }

    @Test func versionInUseStaysUntilTheNewModelsAreReady() async throws {
        let one = Data(repeating: 1, count: 4096), two = Data(repeating: 2, count: 5000)
        let server = try LocalRangeFileServer(payload: one)
        defer { server.stop() }
        let v1 = Self.script("一", port: server.port, file: "a.bin", payload: one)
        let v2 = Self.script("二", port: server.port, file: "b.bin", payload: two)
        let service = try await Self.service(v1, server: server)
        defer { try? FileManager.default.removeItem(at: service.folder) }

        let outcome = try service.registry.update(id: service.id, source: v2)
        #expect(outcome.staged && outcome.modelsChanged)
        try Self.inUse(service, is: v1, holding: one)
        let pending = try #require(service.registry.pendingUpdate(for: service.id))
        #expect(pending.source == v2)

        // The new models fail to download: the old version is untouched and still in use.
        server.setPayload(two)
        server.mode = .corruptLastByte
        await #expect(throws: (any Error).self) { try await Self.download(pending) }
        #expect(try service.registry.finishUpdate(id: service.id) == nil)
        try Self.inUse(service, is: v1, holding: one)

        server.mode = .normal
        try await Self.download(pending)
        let finished = try #require(try service.registry.finishUpdate(id: service.id))
        #expect(finished.pendingModels == nil)
        try Self.inUse(service, is: v2, holding: two)
        #expect(service.registry.pendingUpdate(for: service.id) == nil)
        let left = try FileManager.default.contentsOfDirectory(atPath: service.dir.path)
        #expect(!left.contains { $0.hasPrefix("update-") || $0.hasPrefix(".retired-") }, "\(left)")
    }

    @Test func aReplacedUpdateLeavesNothingToTheNextOne() async throws {
        let one = Data(repeating: 1, count: 4096), two = Data(repeating: 2, count: 4096), three = Data(repeating: 3, count: 4096)
        let server = try LocalRangeFileServer(payload: one)
        defer { server.stop() }
        let v1 = Self.script("一", port: server.port, file: "a.bin", payload: one)
        let v2 = Self.script("二", port: server.port, file: "b.bin", payload: two, prepareFails: true)
        let v3 = Self.script("三", port: server.port, file: "c.bin", payload: three)
        let service = try await Self.service(v1, server: server)
        defer { try? FileManager.default.removeItem(at: service.folder) }

        // v2's file is downloaded and marked done, the update not ready (as when the app quit
        // before that download stopped); then v3 comes, the same file name for other contents.
        try service.registry.update(id: service.id, source: v2)
        let second = try #require(service.registry.pendingUpdate(for: service.id))
        server.setPayload(two)
        await #expect(throws: (any Error).self) { try await Self.download(second) }
        try service.registry.update(id: service.id, source: v3)
        let third = try #require(service.registry.pendingUpdate(for: service.id))
        #expect(third.modelsDir != second.modelsDir)

        server.setPayload(three)
        try await Self.download(third)
        try service.registry.finishUpdate(id: service.id)
        try Self.inUse(service, is: v3, holding: three)
        service.registry.removeUpdateLeftovers(id: service.id)
        #expect(!FileManager.default.fileExists(atPath: second.modelsDir.path))
    }

    @Test func anUpdateInterruptedAfterItsModelsMovedFinishesNextTime() async throws {
        let one = Data(repeating: 1, count: 4096), two = Data(repeating: 2, count: 4096)
        let server = try LocalRangeFileServer(payload: one)
        defer { server.stop() }
        let v1 = Self.script("一", port: server.port, file: "a.bin", payload: one)
        let v2 = Self.script("二", port: server.port, file: "b.bin", payload: two)
        let service = try await Self.service(v1, server: server)
        defer { try? FileManager.default.removeItem(at: service.folder) }

        try service.registry.update(id: service.id, source: v2)
        let pending = try #require(service.registry.pendingUpdate(for: service.id))
        server.setPayload(two)
        try await Self.download(pending)
        // The first step of finishUpdate done, the app gone before the script and list.
        let fm = FileManager.default
        try fm.moveItem(at: service.models, to: service.dir.appendingPathComponent(".retired-test", isDirectory: true))
        try fm.moveItem(at: pending.modelsDir, to: service.models)

        #expect(try service.registry.finishUpdate(id: service.id) != nil)
        try Self.inUse(service, is: v2, holding: two)
        #expect(!fm.fileExists(atPath: service.dir.appendingPathComponent(".retired-test").path))
    }

    @Test func anUpdateWithTheSameModelsGoesInAtOnce() async throws {
        let one = Data(repeating: 1, count: 4096)
        let server = try LocalRangeFileServer(payload: one)
        defer { server.stop() }
        let v1 = Self.script("一", port: server.port, file: "a.bin", payload: one)
        let v2 = Self.script("二", port: server.port, file: "a.bin", payload: one)
        let service = try await Self.service(v1, server: server)
        defer { try? FileManager.default.removeItem(at: service.folder) }

        let outcome = try service.registry.update(id: service.id, source: v2)
        #expect(!outcome.staged && !outcome.modelsChanged)
        try Self.inUse(service, is: v2, holding: one)
    }

    /// The update's preparing wrote the state the version in use reads,
    /// and failing, left it there.
    @Test func anUpdatePreparingKeepsToItsOwnState() async throws {
        let one = Data(repeating: 1, count: 4096), two = Data(repeating: 2, count: 4096)
        let server = try LocalRangeFileServer(payload: one)
        defer { server.stop() }
        let v1 = Self.script("一", port: server.port, file: "a.bin", payload: one)
        let failing = Self.script("二", port: server.port, file: "b.bin", payload: two, prepareFails: true, prepareWrites: "二")
        let working = Self.script("三", port: server.port, file: "b.bin", payload: two, prepareWrites: "三")
        let service = try await Self.service(v1, server: server)
        defer { try? FileManager.default.removeItem(at: service.folder) }
        service.storage.write("一", for: "索引")
        server.setPayload(two)

        try service.registry.update(id: service.id, source: failing)
        let first = try #require(service.registry.pendingUpdate(for: service.id))
        await #expect(throws: (any Error).self) { try await Self.download(first) }
        #expect(service.storage.read("索引") == "一")

        try service.registry.update(id: service.id, source: working)
        let second = try #require(service.registry.pendingUpdate(for: service.id))
        try await Self.download(second)
        #expect(service.storage.read("索引") == "一")
        try service.registry.finishUpdate(id: service.id)
        #expect(service.storage.read("索引") == "三")
    }

    /// The script went in and the list was not written (the app gone, the disk full): updating
    /// again from the same link puts the list right (it answered "unchanged" before).
    @Test func theSameScriptAgainRepairsItsList() async throws {
        let one = Data(repeating: 1, count: 4096)
        let server = try LocalRangeFileServer(payload: one)
        defer { server.stop() }
        let v1 = Self.script("一", port: server.port, file: "a.bin", payload: one)
        let v2 = v1.replacingOccurrences(of: "name: \"更新测试\"", with: "name: \"更新测试二\", fields: [{ key: \"lang\", label: \"语言\" }]")
        let service = try await Self.service(v1, server: server)
        defer { try? FileManager.default.removeItem(at: service.folder) }
        try Data(v2.utf8).write(to: service.registry.scriptURL(for: service.id), options: .atomic)

        try service.registry.update(id: service.id, source: v2)
        #expect(service.record.manifest == (try VoiceCustomRuntime.inspect(source: v2)))
    }

    /// An update going in while the user held to speak moved the models
    /// the script was reading.
    @Test func replacingWaitsForTheUtteranceGoingOn() async throws {
        let runtime = VoiceCustomRuntime(idleTimeoutSeconds: 60)
        defer { runtime.teardown() }
        let script = """
        defineVoiceService({
          audio: { format: "wav", sampleRate: 16000 },
          async start() { return { async finish() { return "说完"; } }; }
        });
        """
        let collector = EventCollector()
        let session = try runtime.openSession(
            sampleRate: 16_000, manifest: try VoiceCustomRuntime.inspect(source: script), source: script,
            config: [:], storage: VoiceMemoryStateStore()
        ) { collector.append($0) }
        let replaced = ReplacedFlag()
        try await Task.sleep(for: .milliseconds(200))
        runtime.replaceWhenIdle { replaced.set() }
        try await Task.sleep(for: .milliseconds(300))
        #expect(!replaced.isSet, "not while listening")

        let pcm = [Float](repeating: 0.1, count: 3_200)
        pcm.withUnsafeBufferPointer { session.push($0.baseAddress!, count: $0.count) }
        session.finish()
        #expect(try await collector.waitForTerminal(timeoutSeconds: 3) == .final("说完"))
        try await Task.sleep(for: .milliseconds(200))
        #expect(replaced.isSet, "once the utterance ended")
    }

    /// An update downloaded and waiting to go in (the user speaking,
    /// or the disk full as it went in) was downloaded again from nothing when "update" was tapped
    /// again, its ready mark deleted first; offline, it was lost.
    @Test func aReadyUpdateIsNotDownloadedAgain() async throws {
        let one = Data(repeating: 1, count: 4096), two = Data(repeating: 2, count: 4096)
        let server = try LocalRangeFileServer(payload: one)
        let v1 = Self.script("一", port: server.port, file: "a.bin", payload: one)
        let v2 = Self.script("二", port: server.port, file: "b.bin", payload: two)
        let service = try await Self.service(v1, server: server)
        defer { try? FileManager.default.removeItem(at: service.folder) }
        try service.registry.update(id: service.id, source: v2)
        let pending = try #require(service.registry.pendingUpdate(for: service.id))
        server.setPayload(two)
        try await Self.download(pending)
        server.stop()

        try await Self.download(pending)
        #expect(try service.registry.finishUpdate(id: service.id) != nil)
        try Self.inUse(service, is: v2, holding: two)
    }

    /// The disk full as an update went in (the models moved, the list
    /// not written), then the link back to the old version: the old models were deleted as left
    /// over and the list named the old version over the new models, neither usable.
    @Test func anUpdateCutShortByAFullDiskLeavesAVersionInUse() async throws {
        let one = Data(repeating: 1, count: 4096), two = Data(repeating: 2, count: 4096)
        let server = try LocalRangeFileServer(payload: one)
        defer { server.stop() }
        let v1 = Self.script("一", port: server.port, file: "a.bin", payload: one)
        let v2 = Self.script("二", port: server.port, file: "b.bin", payload: two)
        let service = try await Self.service(v1, server: server)
        defer { try? FileManager.default.removeItem(at: service.folder) }
        try service.registry.update(id: service.id, source: v2)
        let pending = try #require(service.registry.pendingUpdate(for: service.id))
        server.setPayload(two)
        try await Self.download(pending)

        let list = service.registry.listURL.path
        try FileManager.default.setAttributes([.immutable: true], ofItemAtPath: list)
        #expect(throws: (any Error).self) { try service.registry.finishUpdate(id: service.id) }
        try FileManager.default.setAttributes([.immutable: false], ofItemAtPath: list)

        service.registry.removeUpdateLeftovers(id: service.id)
        try service.registry.update(id: service.id, source: v1)
        service.registry.removeUpdateLeftovers(id: service.id)
        let record = service.record
        #expect(VoiceModelDownloader.inspectState(manifest: record.manifest, modelsDir: service.models).isReady,
                "the version the list names is usable: \(record.manifest.models.first?.url ?? "")")
        #expect(service.registry.source(for: service.id).map { try? VoiceCustomRuntime.inspect(source: $0) } == record.manifest)
    }
}

private final class ReplacedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var isSet: Bool { lock.withLock { value } }
    func set() { lock.withLock { value = true } }
}
