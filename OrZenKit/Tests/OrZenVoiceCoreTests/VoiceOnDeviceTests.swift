import CryptoKit
import Foundation
import Network
import OrZenVoiceCore
import Testing
import zlib

@Suite("OrZenVoiceOnDevice")
struct VoiceOnDeviceTests {
    // MARK: 1. Resumable Download, Corrupt File Rejection & Prepare Pipeline

    @Test func downloaderResumesVerifiesExtractsAndDeletesCorruptPart() async throws {
        // Build a valid ZIP (~192 KB) containing payload.txt inside a subdirectory so mid-stream
        // drop genuinely flushes partial bytes to disk before closing the socket.
        let innerBytes = Data("orzen-model-payload-0123456789".utf8)
        let bigBlob = Data(repeating: 0x5A, count: 192 * 1024)
        let zipData = TestArchiveBuilder.makeZip(entries: [
            ("weights/payload.txt", innerBytes),
            ("weights/bias.bin", bigBlob),
        ])
        let expectedSHA = SHA256.hash(data: zipData).map { String(format: "%02x", $0) }.joined()
        let expectedMD5 = Insecure.MD5.hash(data: zipData).map { String(format: "%02x", $0) }.joined()

        let server = try LocalRangeFileServer(payload: zipData)
        defer { server.stop() }

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-dl-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let modelsDir = tempDir.appendingPathComponent("models", isDirectory: true)
        let storage = VoiceFileStateStore(fileURL: tempDir.appendingPathComponent("state.json"))

        let script = """
        defineVoiceService({
          name: "测试端侧下载",
          models: [
            {
              id: "pkg",
              url: "http://127.0.0.1:\(server.port)/model.zip",
              path: "pkg",
              size: \(zipData.count),
              sha256: "\(expectedSHA)",
              md5: "\(expectedMD5)",
              extract: "zip"
            }
          ],
          audio: { format: "wav", sampleRate: 16000 },
          async prepare(ctx) {
            const text = ctx.modelFiles.readText("pkg/weights/payload.txt");
            ctx.modelFiles.writeBytes("prepared.txt", ctx.encoding.utf8Encode("OK:" + text));
            ctx.modelFiles.remove("pkg/weights/payload.txt");
          },
          async start(ctx) {
            return {
              async finish() {
                return ctx.modelFiles.readText("prepared.txt");
              }
            };
          }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)
        #expect(manifest.models.count == 1)
        #expect(manifest.hasPrepare)

        // (A) Corrupt bytes: must fail verification and delete .part without leaving junk.
        server.mode = .corruptLastByte
        do {
            try await VoiceModelDownloader.downloadAndPrepare(
                manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir, onProgress: { _ in }
            )
            Issue.record("expected integrity verification failure")
        } catch let err as VoiceServiceError {
            #expect(err.message.contains("校验") || err.message.contains("不符"))
        }
        let partPath = modelsDir.appendingPathComponent(".downloading/pkg.part")
        #expect(!FileManager.default.fileExists(atPath: partPath.path))
        #expect(!VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: modelsDir).isReady)

        // (B) Mid-stream drop -> leaves resumable .part -> second call sends HTTP Range and completes.
        server.mode = .dropAfter(zipData.count / 2)
        do {
            try await VoiceModelDownloader.downloadAndPrepare(
                manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir, onProgress: { _ in }
            )
            Issue.record("expected dropped connection error")
        } catch {}
        let stateAfterDrop = VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: modelsDir)
        if case .notDownloaded(_, let resumable) = stateAfterDrop {
            #expect(resumable > 0 && resumable < Int64(zipData.count))
        } else {
            Issue.record("expected resumable state, got \(stateAfterDrop)")
        }

        server.mode = .normal
        try await VoiceModelDownloader.downloadAndPrepare(
            manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir, onProgress: { _ in }
        )
        #expect(server.sawRangeRequest)
        #expect(VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: modelsDir).isReady)
        let prepared = try String(contentsOf: modelsDir.appendingPathComponent("prepared.txt"), encoding: .utf8)
        #expect(prepared == "OK:orzen-model-payload-0123456789")
        #expect(!FileManager.default.fileExists(atPath: modelsDir.appendingPathComponent("pkg/weights/payload.txt").path))

        // (C) Redownload when server ignores Range and returns 200 OK still succeeds cleanly.
        server.mode = .ignoreRangeReturn200
        try await VoiceModelDownloader.downloadAndPrepare(
            manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir, redownload: true, onProgress: { _ in }
        )
        #expect(VoiceModelDownloader.inspectState(manifest: manifest, modelsDir: modelsDir).isReady)
    }

    // MARK: 2. Model Sandbox & Archive Path Traversal / Symlink Protection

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

        // Native binary helpers: copySlice + transposeInt8.
        // Matrix 2x3: [[1, 2, 3], [4, 5, 6]] -> transposed 3x2: [[1, 4], [2, 5], [3, 6]]
        try sandbox.writeBytes("src.bin", data: Data([0xAA, 1, 2, 3, 4, 5, 6, 0xBB]))
        let writtenSlice = try sandbox.copySlice(srcRel: "src.bin", offset: 1, length: 6, dstRel: "out.bin", append: false)
        #expect(writtenSlice == 0)
        let writtenT = try sandbox.transposeInt8(srcRel: "src.bin", offset: 1, rows: 2, cols: 3, dstRel: "out.bin", append: true)
        #expect(writtenT == 6)
        let combined = try sandbox.readBytes("out.bin")
        #expect(combined == Data([1, 2, 3, 4, 5, 6, 1, 4, 2, 5, 3, 6]))

        // Valid ZIP + tar.gz + tar.bz2 extraction.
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

        // Valid tar.bz2 built via system /usr/bin/bzip2 on macOS to verify libbz2 streaming decoder.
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

    // MARK: 3. Real ONNX Runtime Inference, In-Place KV Cache & Native Acoustic Features

    @Test func onnxRuntimeKVCacheAndAcousticFeaturesEndToEnd() async throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-ort-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let modelsDir = tempDir.appendingPathComponent("models", isDirectory: true)
        try FileManager.default.createDirectory(at: modelsDir, withIntermediateDirectories: true)

        try MinimalONNXBuilder.makeAddModel(bias: [0.5, 1.0, 10.0, -2.0])
            .write(to: modelsDir.appendingPathComponent("add.onnx"))
        try MinimalONNXBuilder.makeKVModel(maxLen: 4, kvHeads: 1, headDim: 2)
            .write(to: modelsDir.appendingPathComponent("kv.onnx"))

        let storage = VoiceFileStateStore(fileURL: tempDir.appendingPathComponent("state.json"))
        let runtime = VoiceCustomRuntime(idleTimeoutSeconds: 60)
        defer { runtime.teardown() }

        let script = """
        defineVoiceService({
          name: "ONNX端到端测试",
          audio: { format: "pcm", sampleRate: 16000, frameMs: 20, chunkFrames: 5 },
          async start(ctx) {
            const addSess = ctx.onnx.load("add.onnx", { threads: 1 });
            const kvSess = ctx.onnx.load("kv.onnx", { threads: 1 });
            const fb = ctx.audio.createFbank({ sampleRate: 16000, numMelBins: 39, appendEnergy: true });
            const chunks = [];
            let fbFrames = 0;
            return {
              onAudio(pcm) {
                chunks.push(pcm);
                const r = fb.push(pcm);
                fbFrames += r.numFrames;
              },
              finish() {
                let totalLen = 0;
                for (let i = 0; i < chunks.length; i++) totalLen += chunks[i].byteLength;
                const merged = new Uint8Array(totalLen);
                let off = 0;
                for (let i = 0; i < chunks.length; i++) {
                  merged.set(chunks[i], off);
                  off += chunks[i].byteLength;
                }
                const mel = ctx.audio.whisperMel(merged, { sampleRate: 16000, numMelBins: 128 });

                const addOut = addSess.run({ x: { type: "float32", dims: [1, 4], data: [1, 2, 3, 4] } });
                const bestIdx = addOut.y.argmax();
                const addVals = addOut.y.toFloat32();
                addOut.y.dispose();

                const kv = ctx.onnx.createKVCache({ layers: 1, maxLen: 4, kvHeads: 1, headDim: 2, dtype: "float32" });
                const kvIn = ["past_k_0", "past_v_0"];
                const kvOut = ["present_k_0", "present_v_0"];

                const o0 = kvSess.run(
                  { x: { type: "float32", dims: [1, 1, 1, 2], data: [1.0, 2.0] } },
                  { outputs: ["logits"], kv: { cache: kv, inputNames: kvIn, outputNames: kvOut, position: 0 } }
                );
                o0.logits.dispose();

                const o1 = kvSess.run(
                  { x: { type: "float32", dims: [1, 1, 1, 2], data: [3.0, 4.0] } },
                  { kv: { cache: kv, inputNames: kvIn, outputNames: kvOut, position: 1 } }
                );
                o1.logits.dispose();

                const o2 = kvSess.run(
                  { x: { type: "float32", dims: [1, 1, 1, 2], data: [0.0, 0.0] } },
                  { outputs: ["logits"], kv: { cache: kv, inputNames: kvIn, outputNames: kvOut, position: 2 } }
                );
                const logits = o2.logits.toFloat32();
                o2.logits.dispose();

                kv.dispose();
                fb.dispose();
                addSess.dispose();
                kvSess.dispose();

                return JSON.stringify({
                  bestIdx,
                  y2: Math.round(addVals[2]),
                  kv00: Math.round(logits[0]),
                  kv01: Math.round(logits[1]),
                  kv10: Math.round(logits[2]),
                  kv11: Math.round(logits[3]),
                  fbFrames,
                  melFrames: mel.numFrames,
                  melDim: mel.dim
                });
              }
            };
          }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)
        let outcome = await runCustomUtterance(
            runtime: runtime, manifest: manifest, source: script,
            config: [:], storage: storage, modelsDir: modelsDir, durationSec: 0.5
        )
        guard case .final(let jsonText) = outcome else {
            Issue.record("expected final result, got \(outcome)")
            return
        }
        let parsed = try JSONSerialization.jsonObject(with: Data(jsonText.utf8)) as! [String: Any]
        #expect((parsed["bestIdx"] as? Int) == 2)
        #expect((parsed["y2"] as? Int) == 13)
        // Step 0 wrote [1,2] into slot 0 -> past_k+past_v = [2,4]; step 1 wrote [3,4] into slot 1 -> [6,8].
        #expect((parsed["kv00"] as? Int) == 2)
        #expect((parsed["kv01"] as? Int) == 4)
        #expect((parsed["kv10"] as? Int) == 6)
        #expect((parsed["kv11"] as? Int) == 8)
        #expect((parsed["fbFrames"] as? Int ?? 0) >= 40)
        #expect((parsed["melFrames"] as? Int ?? 0) >= 40)
        #expect((parsed["melDim"] as? Int) == 128)
    }

    // MARK: 4. Manifest Validation & Offline Prepare Guard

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

    // MARK: 5. Review #1 & #3: Active Extraction Protected from inspectState + Excluded from Backup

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

        // Repeatedly call inspectState and cleanOrphanedStaging while extracting (simulates tapping composer prewarm).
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

        // Review #3: modelsDir must be excluded from iCloud / Time Machine backups.
        let rv = try modelsDir.resourceValues(forKeys: [.isExcludedFromBackupKey])
        #expect(rv.isExcludedFromBackup == true)
    }

    // MARK: 6. Review #2 & #4: Immediate Pause, Cancellable Extraction & Cancellable Prepare

    @Test func immediateCancellationAndPrepareAbortNeverHangOrRecreateFiles() async throws {
        // (A) Tight immediate-cancel race loop (review #4): cancel immediately after spawning download.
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
                // Expected prompt cancellation without hanging.
            }
        }

        // (B) Mid-extraction cancellation stops promptly and does not write remaining entries (review #2).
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

        // (C) Cancellable prepare(ctx) + deleted root directory protection (review #2).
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

    // MARK: 7. Review #5: Conditional Resume (ETag Change) & HTML Error Page Rejection

    @Test func resumeDetectsChangedResourceAndRejectsHTMLWithoutChecksums() async throws {
        let v1 = Data(repeating: 0x41, count: 160 * 1024)
        let v2 = Data(repeating: 0x42, count: 160 * 1024)
        let server = try LocalRangeFileServer(payload: v1)
        defer { server.stop() }
        server.etag = "\"ver-1\""

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-etag-html-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let modelsDir = tempDir.appendingPathComponent("models", isDirectory: true)
        let storage = VoiceFileStateStore(fileURL: tempDir.appendingPathComponent("s.json"))

        // Deliberately omit size/sha256/md5 to test validator & HTML guards.
        let script = """
        defineVoiceService({
          models: [{ id: "weights", url: "http://127.0.0.1:\(server.port)/weights.bin", path: "weights.bin" }],
          async start() { return { finish() { return ""; } }; }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)

        // 1. HTML Content-Type must be rejected even with HTTP 200 and no checksums.
        server.mode = .htmlErrorPage
        do {
            try await VoiceModelDownloader.downloadAndPrepare(
                manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir, onProgress: { _ in }
            )
            Issue.record("expected HTML Content-Type rejection")
        } catch let err as VoiceServiceError {
            #expect(err.message.contains("网页"))
        }

        // 2. Octet-stream response containing <!DOCTYPE html> must also be rejected and cleaned up.
        server.mode = .htmlDisguisedAsBinary
        do {
            try await VoiceModelDownloader.downloadAndPrepare(
                manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir, onProgress: { _ in }
            )
            Issue.record("expected disguised HTML rejection")
        } catch let err as VoiceServiceError {
            #expect(err.message.contains("错误页面"))
        }
        #expect(!FileManager.default.fileExists(atPath: modelsDir.appendingPathComponent("weights.bin").path))

        // 3. Partial v1 download drops mid-stream -> upstream switches to v2 (ETag "ver-2") -> even if server
        //    ignores If-Range and sends 206 with ETag "ver-2", downloader detects change and fetches pure v2!
        server.mode = .dropAfter(80 * 1024)
        do {
            try await VoiceModelDownloader.downloadAndPrepare(
                manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir, onProgress: { _ in }
            )
            Issue.record("expected mid-stream drop")
        } catch {}

        server.setPayload(v2, etag: "\"ver-2\"")
        server.mode = .ignoreIfRangeReturn206
        try await VoiceModelDownloader.downloadAndPrepare(
            manifest: manifest, source: script, config: [:], storage: storage, modelsDir: modelsDir, onProgress: { _ in }
        )
        #expect(server.sawIfRangeValue == "\"ver-1\"")
        let finalBytes = try Data(contentsOf: modelsDir.appendingPathComponent("weights.bin"))
        #expect(finalBytes == v2)
    }

    // MARK: Helpers

    private func runCustomUtterance(
        runtime: VoiceCustomRuntime,
        manifest: VoiceCustomManifest,
        source: String,
        config: [String: String],
        storage: VoiceStateStore,
        modelsDir: URL?,
        durationSec: Double
    ) async -> VoiceEvent {
        await withCheckedContinuation { cont in
            let lock = NSLock()
            var resumed = false
            var session: VoiceCustomSession? = try? runtime.openSession(
                sampleRate: 16_000,
                manifest: manifest,
                source: source,
                config: config,
                storage: storage,
                modelsDir: modelsDir
            ) { event in
                switch event {
                case .final, .failure:
                    let shouldResume: Bool = lock.withLock {
                        if resumed { return false }
                        resumed = true
                        return true
                    }
                    if shouldResume { cont.resume(returning: event) }
                case .partial, .status:
                    break
                }
            }
            let total = Int(16_000 * durationSec)
            var samples = [Float](repeating: 0, count: total)
            for i in 0..<total {
                samples[i] = sin(2 * .pi * 440 * Float(i) / 16_000) * 0.35
            }
            samples.withUnsafeBufferPointer { ptr in
                session?.push(ptr.baseAddress!, count: ptr.count)
            }
            session?.finish()
            session = nil
        }
    }
}

// MARK: - Local Range HTTP Server

private final class LocalRangeFileServer: @unchecked Sendable {
    enum Mode: Sendable {
        case normal
        case corruptLastByte
        case dropAfter(Int)
        case ignoreRangeReturn200
        case ignoreIfRangeReturn206
        case delayHeaders(TimeInterval)
        case htmlErrorPage
        case htmlDisguisedAsBinary
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "orzen.voice.range.server")
    private let stateLock = NSLock()
    private var _payload: Data
    private var _etag: String?
    private var _mode: Mode = .normal
    private var _sawRange = false
    private var _sawIfRange: String?
    private(set) var port: UInt16 = 0

    var mode: Mode {
        get { stateLock.withLock { _mode } }
        set { stateLock.withLock { _mode = newValue } }
    }
    var etag: String? {
        get { stateLock.withLock { _etag } }
        set { stateLock.withLock { _etag = newValue } }
    }
    var sawRangeRequest: Bool { stateLock.withLock { _sawRange } }
    var sawIfRangeValue: String? { stateLock.withLock { _sawIfRange } }

    func setPayload(_ data: Data, etag: String? = nil) {
        stateLock.withLock {
            _payload = data
            _etag = etag
        }
    }

    init(payload: Data) throws {
        self._payload = payload
        self.listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success, let bound = listener.port?.rawValue, bound > 0 else {
            throw NSError(domain: "LocalRangeFileServer", code: 1)
        }
        port = bound
    }

    func stop() { listener.cancel() }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        receive(conn, buffer: Data())
    }

    private func receive(_ conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, isComplete, _ in
            guard let self else { return }
            var buf = buffer
            if let data { buf.append(data) }
            guard let endRange = buf.range(of: Data("\r\n\r\n".utf8)) else {
                if !isComplete { self.receive(conn, buffer: buf) }
                return
            }
            let head = String(decoding: buf[..<endRange.lowerBound], as: UTF8.self)
            var rangeStart: Int?
            var ifRange: String?
            for line in head.components(separatedBy: "\r\n") {
                let lower = line.lowercased()
                if lower.hasPrefix("range:") {
                    let v = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                    if v.hasPrefix("bytes="), let dash = v.firstIndex(of: "-") {
                        rangeStart = Int(v[v.index(v.startIndex, offsetBy: 6)..<dash])
                        self.stateLock.withLock { self._sawRange = true }
                    }
                } else if lower.hasPrefix("if-range:") {
                    ifRange = line.dropFirst(9).trimmingCharacters(in: .whitespaces)
                    self.stateLock.withLock { self._sawIfRange = ifRange }
                }
            }

            let (currentPayload, currentETag, currentMode) = self.stateLock.withLock { (self._payload, self._etag, self._mode) }
            let etagLine = currentETag.map { "ETag: \($0)\r\n" } ?? ""
            var body = currentPayload
            switch currentMode {
            case .corruptLastByte:
                if !body.isEmpty { body[body.count - 1] ^= 0xFF }
                let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                self.sendAndClose(conn, head: resp, body: body)
            case .dropAfter(let n):
                let cut = min(n, body.count)
                let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                var packet = Data(resp.utf8)
                packet.append(body.prefix(cut))
                conn.send(content: packet, completion: .contentProcessed { _ in
                    self.queue.asyncAfter(deadline: .now() + 0.15) { conn.cancel() }
                })
            case .ignoreRangeReturn200:
                let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                self.sendAndClose(conn, head: resp, body: body)
            case .ignoreIfRangeReturn206:
                // Deliberately ignores If-Range mismatch and returns 206 with the NEW ETag.
                if let start = rangeStart, start > 0, start < body.count {
                    let slice = Data(body[start...])
                    let resp = "HTTP/1.1 206 Partial Content\r\n\(etagLine)Content-Range: bytes \(start)-\(body.count - 1)/\(body.count)\r\nContent-Length: \(slice.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: slice)
                } else {
                    let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Accept-Ranges: bytes\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: body)
                }
            case .delayHeaders(let delay):
                self.queue.asyncAfter(deadline: .now() + delay) {
                    let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: body)
                }
            case .htmlErrorPage:
                let html = Data("<html><body>404 Not Found</body></html>".utf8)
                let resp = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(html.count)\r\nConnection: close\r\n\r\n"
                self.sendAndClose(conn, head: resp, body: html)
            case .htmlDisguisedAsBinary:
                let html = Data("  <!DOCTYPE html><html><body>Error</body></html>".utf8)
                let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: \(html.count)\r\nConnection: close\r\n\r\n"
                self.sendAndClose(conn, head: resp, body: html)
            case .normal:
                let allowRange = (ifRange == nil || currentETag == nil || ifRange == currentETag)
                if allowRange, let start = rangeStart, start > 0, start < body.count {
                    let slice = Data(body[start...])
                    let resp = "HTTP/1.1 206 Partial Content\r\n\(etagLine)Content-Range: bytes \(start)-\(body.count - 1)/\(body.count)\r\nContent-Length: \(slice.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: slice)
                } else {
                    let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Accept-Ranges: bytes\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: body)
                }
            }
        }
    }

    private func sendAndClose(_ conn: NWConnection, head: String, body: Data) {
        var packet = Data(head.utf8)
        packet.append(body)
        conn.send(content: packet, completion: .contentProcessed { _ in conn.cancel() })
    }
}

// MARK: - Minimal Archive Builders (ZIP / TAR / GZIP)

private enum TestArchiveBuilder {
    enum TarEntry {
        case file(name: String, data: Data)
        case symlink(name: String, target: String)
    }

    static func makeZip(entries: [(String, Data)]) -> Data {
        var out = Data()
        var central = Data()
        for (name, data) in entries {
            let nameData = Data(name.utf8)
            let localOffset = UInt32(out.count)
            let crc = UInt32(data.withUnsafeBytes { raw -> uLong in
                let ptr = raw.bindMemory(to: Bytef.self).baseAddress
                return crc32(0, ptr, uInt(data.count))
            })
            let sz = UInt32(data.count)

            appendLE32(&out, 0x04034B50)
            appendLE16(&out, 20); appendLE16(&out, 0); appendLE16(&out, 0) // store
            appendLE16(&out, 0); appendLE16(&out, 0)
            appendLE32(&out, crc); appendLE32(&out, sz); appendLE32(&out, sz)
            appendLE16(&out, UInt16(nameData.count)); appendLE16(&out, 0)
            out.append(nameData)
            out.append(data)

            appendLE32(&central, 0x02014B50)
            appendLE16(&central, 20); appendLE16(&central, 20); appendLE16(&central, 0); appendLE16(&central, 0)
            appendLE16(&central, 0); appendLE16(&central, 0)
            appendLE32(&central, crc); appendLE32(&central, sz); appendLE32(&central, sz)
            appendLE16(&central, UInt16(nameData.count)); appendLE16(&central, 0); appendLE16(&central, 0)
            appendLE16(&central, 0); appendLE16(&central, 0)
            appendLE32(&central, 0); appendLE32(&central, localOffset)
            central.append(nameData)
        }
        let cdOffset = UInt32(out.count)
        out.append(central)
        appendLE32(&out, 0x06054B50)
        appendLE16(&out, 0); appendLE16(&out, 0)
        appendLE16(&out, UInt16(entries.count)); appendLE16(&out, UInt16(entries.count))
        appendLE32(&out, UInt32(central.count)); appendLE32(&out, cdOffset)
        appendLE16(&out, 0)
        return out
    }

    static func makeTar(entries: [TarEntry]) -> Data {
        var out = Data()
        for entry in entries {
            var header = Data(count: 512)
            let name: String
            let typeFlag: UInt8
            let linkName: String
            let payload: Data
            switch entry {
            case .file(let n, let d):
                name = n; typeFlag = 0x30; linkName = ""; payload = d
            case .symlink(let n, let t):
                name = n; typeFlag = 0x32; linkName = t; payload = Data()
            }
            writeASCII(&header, offset: 0, maxLen: 100, text: name)
            writeASCII(&header, offset: 100, maxLen: 8, text: "0000644")
            writeASCII(&header, offset: 108, maxLen: 8, text: "0000000")
            writeASCII(&header, offset: 116, maxLen: 8, text: "0000000")
            writeASCII(&header, offset: 124, maxLen: 12, text: String(format: "%011o", payload.count))
            writeASCII(&header, offset: 136, maxLen: 12, text: "00000000000")
            for i in 148..<156 { header[i] = 0x20 }
            header[156] = typeFlag
            if !linkName.isEmpty { writeASCII(&header, offset: 157, maxLen: 100, text: linkName) }
            writeASCII(&header, offset: 257, maxLen: 6, text: "ustar")
            header[263] = 0x30; header[264] = 0x30
            let sum = header.reduce(0) { $0 + Int($1) }
            writeASCII(&header, offset: 148, maxLen: 7, text: String(format: "%06o", sum))
            header[155] = 0x20
            out.append(header)
            if !payload.isEmpty {
                out.append(payload)
                let rem = payload.count % 512
                if rem != 0 { out.append(Data(count: 512 - rem)) }
            }
        }
        out.append(Data(count: 1024))
        return out
    }

    static func gzip(_ input: Data) -> Data {
        var stream = z_stream()
        deflateInit2_(&stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, 15 + 16, 8, Z_DEFAULT_STRATEGY, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        defer { deflateEnd(&stream) }
        var output = Data()
        var buf = [UInt8](repeating: 0, count: 16_384)
        input.withUnsafeBytes { raw in
            stream.next_in = UnsafeMutablePointer(mutating: raw.bindMemory(to: Bytef.self).baseAddress)
            stream.avail_in = uInt(input.count)
            repeat {
                let cap = buf.count
                let produced: Int = buf.withUnsafeMutableBytes { outRaw in
                    stream.next_out = outRaw.bindMemory(to: Bytef.self).baseAddress
                    stream.avail_out = uInt(cap)
                    _ = deflate(&stream, Z_FINISH)
                    return cap - Int(stream.avail_out)
                }
                if produced > 0 { output.append(contentsOf: buf[0..<produced]) }
            } while stream.avail_out == 0
        }
        return output
    }

    private static func writeASCII(_ data: inout Data, offset: Int, maxLen: Int, text: String) {
        let bytes = Array(text.utf8.prefix(maxLen))
        for (i, b) in bytes.enumerated() { data[offset + i] = b }
    }
    private static func appendLE16(_ data: inout Data, _ v: UInt16) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
    private static func appendLE32(_ data: inout Data, _ v: UInt32) {
        var le = v.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}

// MARK: - Minimal ONNX Protobuf Builder (Opset 13, IR 7)

private enum MinimalONNXBuilder {
    /// Builds `y = Add(x, b)` with shape `[1, bias.count]`.
    static func makeAddModel(bias: [Float]) -> Data {
        var rawBias = Data()
        for f in bias {
            var bits = f.bitPattern.littleEndian
            withUnsafeBytes(of: &bits) { rawBias.append(contentsOf: $0) }
        }
        let initTensor = pbMessage([
            pbVarint(1, 1),
            pbVarint(1, UInt64(bias.count)),
            pbVarint(2, 1), // FLOAT
            pbString(8, "b"),
            pbBytes(9, rawBias),
        ])
        let node = pbMessage([
            pbString(1, "x"),
            pbString(1, "b"),
            pbString(2, "y"),
            pbString(4, "Add"),
        ])
        let shape: [Int64] = [1, Int64(bias.count)]
        let graph = pbMessage([
            pbBytes(1, node),
            pbString(2, "add_graph"),
            pbBytes(5, initTensor),
            pbBytes(11, valueInfo(name: "x", dims: shape)),
            pbBytes(12, valueInfo(name: "y", dims: shape)),
        ])
        return wrapModel(graph: graph)
    }

    /// Builds a 1-layer KV test model:
    /// inputs: `x [1,1,H,D]`, `past_k_0 [1,L,H,D]`, `past_v_0 [1,L,H,D]`
    /// outputs: `logits = Add(past_k_0, past_v_0)`, `present_k_0 = Identity(x)`, `present_v_0 = Identity(x)`
    static func makeKVModel(maxLen: Int64, kvHeads: Int64, headDim: Int64) -> Data {
        let stepShape: [Int64] = [1, 1, kvHeads, headDim]
        let kvShape: [Int64] = [1, maxLen, kvHeads, headDim]
        let addNode = pbMessage([
            pbString(1, "past_k_0"),
            pbString(1, "past_v_0"),
            pbString(2, "logits"),
            pbString(4, "Add"),
        ])
        let idK = pbMessage([pbString(1, "x"), pbString(2, "present_k_0"), pbString(4, "Identity")])
        let idV = pbMessage([pbString(1, "x"), pbString(2, "present_v_0"), pbString(4, "Identity")])
        let graph = pbMessage([
            pbBytes(1, addNode),
            pbBytes(1, idK),
            pbBytes(1, idV),
            pbString(2, "kv_graph"),
            pbBytes(11, valueInfo(name: "x", dims: stepShape)),
            pbBytes(11, valueInfo(name: "past_k_0", dims: kvShape)),
            pbBytes(11, valueInfo(name: "past_v_0", dims: kvShape)),
            pbBytes(12, valueInfo(name: "logits", dims: kvShape)),
            pbBytes(12, valueInfo(name: "present_k_0", dims: stepShape)),
            pbBytes(12, valueInfo(name: "present_v_0", dims: stepShape)),
        ])
        return wrapModel(graph: graph)
    }

    private static func wrapModel(graph: Data) -> Data {
        let opset = pbMessage([pbVarint(2, 13)])
        return pbMessage([
            pbVarint(1, 7),
            pbBytes(7, graph),
            pbBytes(8, opset),
        ])
    }

    private static func valueInfo(name: String, dims: [Int64]) -> Data {
        let shape = pbMessage(dims.map { d in pbBytes(1, pbMessage([pbVarint(1, UInt64(d))])) })
        let tensor = pbMessage([pbVarint(1, 1), pbBytes(2, shape)]) // FLOAT
        let typeProto = pbMessage([pbBytes(1, tensor)])
        return pbMessage([pbString(1, name), pbBytes(2, typeProto)])
    }

    private static func pbMessage(_ parts: [Data]) -> Data {
        var out = Data()
        for p in parts { out.append(p) }
        return out
    }
    private static func pbVarint(_ field: UInt64, _ value: UInt64) -> Data {
        var d = Data()
        encodeVarint(&d, (field << 3) | 0)
        encodeVarint(&d, value)
        return d
    }
    private static func pbBytes(_ field: UInt64, _ bytes: Data) -> Data {
        var d = Data()
        encodeVarint(&d, (field << 3) | 2)
        encodeVarint(&d, UInt64(bytes.count))
        d.append(bytes)
        return d
    }
    private static func pbString(_ field: UInt64, _ s: String) -> Data {
        pbBytes(field, Data(s.utf8))
    }
    private static func encodeVarint(_ out: inout Data, _ v: UInt64) {
        var x = v
        while x >= 0x80 {
            out.append(UInt8((x & 0x7F) | 0x80))
            x >>= 7
        }
        out.append(UInt8(x))
    }
}
