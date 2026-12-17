import Foundation
import OrZenVoiceCore
import Testing

@Suite("OrZenVoiceOnDevice")
struct VoiceOnDeviceTests {
    @Test func sandboxAndArchivesRejectTraversalAndSymlinks() throws {
        let baseDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-sandbox-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: baseDir) }
        let rootDir = baseDir.appendingPathComponent("models", isDirectory: true)
        let outsideFile = baseDir.appendingPathComponent("outside.txt")
        try FileManager.default.createDirectory(at: rootDir, withIntermediateDirectories: true)
        try Data("secret".utf8).write(to: outsideFile)

        let sandbox = try VoiceModelSandbox(rootURL: rootDir)

        // Direct path traversal & absolute paths must be rejected.
        #expect(throws: Error.self) { _ = try sandbox.resolve("../outside.txt") }
        #expect(throws: Error.self) { _ = try sandbox.resolve("/etc/passwd") }
        #expect(throws: Error.self) { _ = try sandbox.resolve("sub/../../outside.txt") }

        // Symlink inside modelsDir pointing outside root must be rejected.
        let linkURL = rootDir.appendingPathComponent("escape-link")
        try FileManager.default.createSymbolicLink(at: linkURL, withDestinationURL: outsideFile)
        #expect(throws: Error.self) { _ = try sandbox.resolve("escape-link") }

        try sandbox.writeBytes("src.bin", data: Data([0xAA, 1, 2, 3, 4, 5, 6, 0xBB]))
        let writtenSlice = try sandbox.copySlice(srcRel: "src.bin", offset: 1, length: 6, dstRel: "out.bin", append: false)
        #expect(writtenSlice == 0)
        let writtenT = try sandbox.transposeInt8(srcRel: "src.bin", offset: 1, rows: 2, cols: 3, dstRel: "out.bin", append: true)
        #expect(writtenT == 6)
        let combined = try sandbox.readBytes("out.bin")
        #expect(combined == Data([1, 2, 3, 4, 5, 6, 1, 4, 2, 5, 3, 6]))

        let goodZip = baseDir.appendingPathComponent("good.zip")
        try TestArchiveBuilder.makeZip(entries: [("a/hello.txt", Data("hello-zip".utf8))]).write(to: goodZip)
        let zipDest = baseDir.appendingPathComponent("out-zip", isDirectory: true)
        _ = try VoiceArchiveExtractor.extract(archiveURL: goodZip, format: .zip, to: zipDest)
        #expect(try String(contentsOf: zipDest.appendingPathComponent("a/hello.txt"), encoding: .utf8) == "hello-zip")

        let goodTar = TestArchiveBuilder.makeTar(entries: [
            .file(name: "dir/msg.txt", data: Data("hello-tar".utf8)),
        ])
        let goodTarGz = baseDir.appendingPathComponent("good.tar.gz")
        try TestArchiveBuilder.gzip(goodTar).write(to: goodTarGz)
        let gzDest = baseDir.appendingPathComponent("out-gz", isDirectory: true)
        _ = try VoiceArchiveExtractor.extract(archiveURL: goodTarGz, format: .tarGz, to: gzDest)
        #expect(try String(contentsOf: gzDest.appendingPathComponent("dir/msg.txt"), encoding: .utf8) == "hello-tar")

        let goodTarFile = baseDir.appendingPathComponent("good.tar")
        try goodTar.write(to: goodTarFile)
        let bz2Proc = Process()
        bz2Proc.executableURL = URL(fileURLWithPath: "/usr/bin/bzip2")
        bz2Proc.arguments = ["-k", "-f", goodTarFile.path]
        try bz2Proc.run()
        bz2Proc.waitUntilExit()
        #expect(bz2Proc.terminationStatus == 0)
        let goodTarBz2 = baseDir.appendingPathComponent("good.tar.bz2")
        let bz2Dest = baseDir.appendingPathComponent("out-bz2", isDirectory: true)
        _ = try VoiceArchiveExtractor.extract(archiveURL: goodTarBz2, format: .tarBz2, to: bz2Dest)
        #expect(try String(contentsOf: bz2Dest.appendingPathComponent("dir/msg.txt"), encoding: .utf8) == "hello-tar")

        // Malicious ZIP with ../evil.txt must fail and never touch parent directory.
        let evilZip = baseDir.appendingPathComponent("evil.zip")
        try TestArchiveBuilder.makeZip(entries: [("../evil-zip.txt", Data("pwn".utf8))]).write(to: evilZip)
        let evilZipDest = baseDir.appendingPathComponent("evil-zip-out", isDirectory: true)
        #expect(throws: Error.self) { _ = try VoiceArchiveExtractor.extract(archiveURL: evilZip, format: .zip, to: evilZipDest) }
        #expect(!FileManager.default.fileExists(atPath: baseDir.appendingPathComponent("evil-zip.txt").path))

        // Malicious tar.gz with symlink and ../evil-tar.txt must fail.
        let evilTarSymlink = baseDir.appendingPathComponent("evil-sym.tar.gz")
        try TestArchiveBuilder.gzip(TestArchiveBuilder.makeTar(entries: [
            .symlink(name: "badlink", target: "../outside.txt"),
        ])).write(to: evilTarSymlink)
        #expect(throws: Error.self) { _ = try VoiceArchiveExtractor.extract(archiveURL: evilTarSymlink, format: .tarGz, to: baseDir.appendingPathComponent("sym-out")) }

        let evilTarDotDot = baseDir.appendingPathComponent("evil-dot.tar.gz")
        try TestArchiveBuilder.gzip(TestArchiveBuilder.makeTar(entries: [
            .file(name: "../evil-tar.txt", data: Data("pwn".utf8)),
        ])).write(to: evilTarDotDot)
        #expect(throws: Error.self) { _ = try VoiceArchiveExtractor.extract(archiveURL: evilTarDotDot, format: .tarGz, to: baseDir.appendingPathComponent("dot-out")) }
        #expect(!FileManager.default.fileExists(atPath: baseDir.appendingPathComponent("evil-tar.txt").path))
    }

    @Test func manifestRejectsUnsafeModelPathsAndPrepareBlocksNetwork() async throws {
        let badTraversal = """
        defineVoiceService({
          models: [{ url: "https://example.com/a.bin", path: "../escape.bin" }],
          async start() { return { finish() { return ""; } }; }
        });
        """
        #expect(throws: Error.self) { _ = try VoiceCustomRuntime.inspect(source: badTraversal) }

        let badScheme = """
        defineVoiceService({
          models: [{ url: "file:///etc/passwd", path: "a.bin" }],
          async start() { return { finish() { return ""; } }; }
        });
        """
        #expect(throws: Error.self) { _ = try VoiceCustomRuntime.inspect(source: badScheme) }

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-prep-net-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)

        let netPrepareScript = """
        defineVoiceService({
          async prepare(ctx) {
            if (typeof __nativeHttpRequest !== "undefined" || typeof __nativeWsConnect !== "undefined" ||
                typeof __nativeHttpCancel !== "undefined" || typeof __nativeWsSend !== "undefined") {
              throw new Error("LEAKED_GLOBAL_NETWORK");
            }
            await ctx.http.request({ url: "http://127.0.0.1:1/forbidden" });
          },
          async start() { return { finish() { return ""; } }; }
        });
        """
        do {
            try await VoiceCustomRuntime.shared.runPrepare(
                source: netPrepareScript,
                config: [:],
                storage: VoiceFileStateStore(fileURL: tempDir.appendingPathComponent("s.json")),
                modelsDir: tempDir
            )
            Issue.record("prepare must reject network access")
        } catch let err as VoiceServiceError {
            #expect(err.message.contains("不允许联网"))
        }
    }

    @Test func inspectStateDoesNotDeleteActiveStagingAndModelsExcludedFromBackup() async throws {
        var entries: [(String, Data)] = []
        for i in 0..<24 {
            entries.append(("part-\(i).bin", Data(repeating: UInt8(i & 0xFF), count: 8192)))
        }
        let zipData = TestArchiveBuilder.makeZip(entries: entries)
        let server = try LocalRangeFileServer(payload: zipData)
        defer { server.stop() }

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-active-staging-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let modelsDir = tempDir.appendingPathComponent("models", isDirectory: true)
        let storage = VoiceFileStateStore(fileURL: tempDir.appendingPathComponent("s.json"))

        let script = """
        defineVoiceService({
          name: "并发状态检查回归",
          models: [{ id: "pkg", url: "http://127.0.0.1:\(server.port)/pkg.zip", path: "pkg", size: \(zipData.count), extract: "zip" }],
          async start() { return { finish() { return "ok"; } }; }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)

        try await VoiceModelDownloader.downloadAndPrepare(
            manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir
        ) { state in
            if case .extracting = state {
                #expect(VoiceModelDownloader.isActive(modelsDir: modelsDir))
                _ = VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: modelsDir)
                VoiceModelDownloader.cleanOrphanedStaging(in: modelsDir)
            }
        }

        #expect(!VoiceModelDownloader.isActive(modelsDir: modelsDir))
        #expect(VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: modelsDir).isReady)
        for i in 0..<24 {
            let p = modelsDir.appendingPathComponent("pkg/part-\(i).bin")
            #expect(FileManager.default.fileExists(atPath: p.path))
        }

        // modelsDir must be excluded from iCloud / Time Machine backups.
        let rv = try modelsDir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        #expect(rv.isExcludedFromBackup == true)
    }

    @Test func immediateCancellationAndPrepareAbortNeverHangOrRecreateFiles() async throws {
        // (A) Tight immediate-cancel race loop: cancel immediately after spawning download.
        let slowBlob = Data(repeating: 0x33, count: 64 * 1024)
        let server = try LocalRangeFileServer(payload: slowBlob)
        defer { server.stop() }
        server.mode = .delayHeaders(0.15)

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-cancel-race-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let modelsDir = tempDir.appendingPathComponent("models", isDirectory: true)
        let storage = VoiceFileStateStore(fileURL: tempDir.appendingPathComponent("s.json"))

        let dlScript = """
        defineVoiceService({
          models: [{ id: "m", url: "http://127.0.0.1:\(server.port)/m.bin", path: "m.bin", size: \(slowBlob.count) }],
          async start() { return { finish() { return ""; } }; }
        });
        """
        let dlManifest = try VoiceCustomRuntime.inspect(source: dlScript)

        for i in 0..<8 {
            let t = Task {
                try await VoiceModelDownloader.downloadAndPrepare(
                    manifest: dlManifest, source: dlScript, config: [:], storage: storage, modelsDir: modelsDir, onProgress: { _ in }
                )
            }
            if i % 2 == 1 { try? await Task.sleep(for: .milliseconds(2)) }
            t.cancel()
            do {
                try await t.value
                Issue.record("expected CancellationError on iteration \(i)")
            } catch is CancellationError {
            }
        }

        var bigEntries: [(String, Data)] = []
        for i in 0..<20 {
            bigEntries.append(("e-\(i).bin", Data(repeating: UInt8(i), count: 16_384)))
        }
        let zipURL = tempDir.appendingPathComponent("cancel-extract.zip")
        try TestArchiveBuilder.makeZip(entries: bigEntries).write(to: zipURL)
        let extractDest = tempDir.appendingPathComponent("cancel-extract-out", isDirectory: true)
        final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            private var n = 0
            func bumpAndShouldCancel() -> Bool {
                lock.withLock { n += 1; return n > 2 }
            }
        }
        let counter = Counter()
        do {
            try VoiceArchiveExtractor.extract(
                archiveURL: zipURL,
                format: .zip,
                to: extractDest,
                shouldCancel: { counter.bumpAndShouldCancel() }
            )
            Issue.record("expected CancellationError during extraction")
        } catch is CancellationError {}
        let extractedCount = (try? FileManager.default.contentsOfDirectory(atPath: extractDest.path).count) ?? 0
        #expect(extractedCount < 20)

        let prepDir = tempDir.appendingPathComponent("prep-cancel", isDirectory: true)
        try FileManager.default.createDirectory(at: prepDir, withIntermediateDirectories: true)
        let slowPrepScript = """
        defineVoiceService({
          async prepare(ctx) {
            await ctx.sleep(10000);
            ctx.modelFiles.writeBytes("ghost.bin", new Uint8Array([1, 2, 3]));
          },
          async start() { return { finish() { return ""; } }; }
        });
        """
        let prepTask = Task {
            try await VoiceCustomRuntime.shared.runPrepare(
                source: slowPrepScript,
                config: [:],
                storage: storage,
                modelsDir: prepDir,
                timeoutSeconds: 30
            )
        }
        try await Task.sleep(for: .milliseconds(50))
        prepTask.cancel()
        do {
            try await prepTask.value
            Issue.record("expected cancelled prepare")
        } catch is CancellationError {}
        try? FileManager.default.removeItem(at: prepDir)
        try await Task.sleep(for: .milliseconds(60))
        #expect(!FileManager.default.fileExists(atPath: prepDir.path))
    }
}
