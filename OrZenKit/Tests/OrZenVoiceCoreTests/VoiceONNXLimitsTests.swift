import Foundation
import OrZenVoiceCore
import Testing

/// Security & boundary validation for the on-device ONNX runner, JS bridge, and mel feature
/// extractors when invoked by third-party custom recognition scripts.
@Suite("VoiceONNXLimits")
struct VoiceONNXLimitsTests {
    @Test func kvCacheRejectsInvalidPositionShapeTypeAndSize() async throws {
        let root = try Self.tempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        try MinimalONNXBuilder.makeKVModel(maxLen: 4, kvHeads: 2, headDim: 2)
            .write(to: root.appendingPathComponent("kv.onnx"))
        try MinimalONNXBuilder.makeMismatchedBatchKVModel(maxLen: 4, kvHeads: 2, headDim: 2)
            .write(to: root.appendingPathComponent("kv_bad_batch.onnx"))
        try MinimalONNXBuilder.makeFloat16DeltaKVModel(maxLen: 4, kvHeads: 2, headDim: 2)
            .write(to: root.appendingPathComponent("kv_fp16.onnx"))

        let script = """
        defineVoiceService({
          name: "KV边界验证",
          audio: { format: "wav", sampleRate: 16000 },
          async start(ctx) {
            return {
              async finish() {
                const failures = [];
                function expectThrow(label, fn) {
                  try { fn(); failures.push(label); } catch (e) {}
                }

                // Oversized / overflowing / non-finite KV cache dimensions must fail cleanly.
                expectThrow("kv-total-cap", () =>
                  ctx.onnx.createKVCache({ layers: 128, maxLen: 8192, kvHeads: 256, headDim: 4096, dtype: "float32" })
                );
                expectThrow("kv-overflow", () =>
                  ctx.onnx.createKVCache({ layers: 2, maxLen: 8192, kvHeads: 1000000, headDim: 1000000, dtype: "float32" })
                );
                expectThrow("kv-nan", () =>
                  ctx.onnx.createKVCache({ layers: NaN, maxLen: 4, kvHeads: 2, headDim: 2, dtype: "float32" })
                );

                const s = ctx.onnx.load("kv.onnx", { threads: 1 });
                const kv = ctx.onnx.createKVCache({ layers: 1, maxLen: 4, kvHeads: 2, headDim: 2, dtype: "float32" });
                const x = ctx.onnx.tensor("float32", [1, 1, 2, 2], [1, 2, 3, 4]);
                const kvBase = { cache: kv, inputNames: ["past_k_0", "past_v_0"], outputNames: ["present_k_0", "present_v_0"] };

                // Negative, at-cap, and non-finite positions must fail instead of writing out of bounds.
                for (const [name, pos] of [["neg", -1], ["cap", 4], ["over", 100], ["nan", NaN], ["inf", Infinity], ["huge", 1e30]]) {
                  expectThrow("pos-" + name, () =>
                    s.run({ x }, { outputs: ["logits"], kv: Object.assign({}, kvBase, { position: pos }) })
                  );
                }

                // Valid position 0 still succeeds.
                const ok = s.run({ x }, { outputs: ["logits"], kv: Object.assign({}, kvBase, { position: 0 }) });
                ok.logits.dispose();
                x.dispose();
                s.dispose();

                // Batch != 1 KV output must fail.
                const sBatch = ctx.onnx.load("kv_bad_batch.onnx", { threads: 1 });
                const x2 = ctx.onnx.tensor("float32", [2, 1, 2, 2], [1, 2, 3, 4, 5, 6, 7, 8]);
                expectThrow("kv-batch", () =>
                  sBatch.run({ x: x2 }, { outputs: ["logits"], kv: Object.assign({}, kvBase, { position: 0 }) })
                );
                x2.dispose();
                sBatch.dispose();

                // FLOAT16 KV output into FLOAT32 KV cache must fail instead of over-reading delta.
                const sFP16 = ctx.onnx.load("kv_fp16.onnx", { threads: 1 });
                const x1 = ctx.onnx.tensor("float32", [1, 1, 2, 2], [1, 2, 3, 4]);
                expectThrow("kv-dtype", () =>
                  sFP16.run({ x: x1 }, { outputs: ["logits"], kv: Object.assign({}, kvBase, { position: 0 }) })
                );
                x1.dispose();
                sFP16.dispose();
                kv.dispose();

                return failures.length === 0 ? "ok" : ("missed:" + failures.join(","));
              }
            };
          }
        });
        """
        let ev = try await Self.runUtterance(source: script, modelsDir: root)
        #expect(ev == .final("ok"))
    }

    @Test func bridgeRejectsNonFiniteNumbersAndInvalidMelParams() async throws {
        let root = try Self.tempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        try Data([1, 2, 3, 4, 5, 6, 7, 8]).write(to: root.appendingPathComponent("a.bin"))

        // Direct Swift guard on VoiceWhisperMel prevents crashes even outside JS.
        let samples = [Float](repeating: 0.1, count: 1_600)
        #expect(VoiceWhisperMel.extract(samples: samples, sampleRate: 16_000, nFft: 400, hopSamples: -10, numMelBins: 128).numFrames == 0)
        #expect(VoiceWhisperMel.extract(samples: samples, sampleRate: 16_000, nFft: -1, hopSamples: 160, numMelBins: 128).numFrames == 0)
        #expect(VoiceWhisperMel.extract(samples: samples, sampleRate: 16_000, nFft: 100_000, hopSamples: 160, numMelBins: 128).numFrames == 0)
        #expect(VoiceWhisperMel.extract(samples: samples, sampleRate: 16_000, nFft: 400, hopSamples: 160, numMelBins: -4).numFrames == 0)
        #expect(VoiceWhisperMel.extract(samples: samples, sampleRate: 16_000, nFft: 400, hopSamples: 160, numMelBins: 128).numFrames > 0)

        let script = """
        defineVoiceService({
          name: "桥接与梅尔校验",
          audio: { format: "wav", sampleRate: 16000 },
          async start(ctx) {
            return {
              async finish() {
                const failures = [];
                function expectThrow(label, fn) {
                  try { fn(); failures.push(label); } catch (e) {}
                }

                // Non-finite and out-of-range numbers across modelFiles & ONNX bridges.
                expectThrow("read-nan", () => ctx.modelFiles.readBytes("a.bin", NaN, 4));
                expectThrow("read-inf", () => ctx.modelFiles.readBytes("a.bin", 0, Infinity));
                expectThrow("read-huge", () => ctx.modelFiles.readBytes("a.bin", 1e30, 4));
                expectThrow("copy-inf", () => ctx.modelFiles.copySlice("a.bin", Infinity, 4, "b.bin", false));
                expectThrow("copy-nan", () => ctx.modelFiles.copySlice("a.bin", 0, NaN, "b.bin", false));
                expectThrow("transpose-nan", () => ctx.modelFiles.transposeInt8("a.bin", NaN, 2, 2, "b.bin", false));
                expectThrow("tensor-nan-dim", () => ctx.onnx.tensor("float32", [NaN], new Uint8Array(0)));
                expectThrow("tensor-huge-dim", () => ctx.onnx.tensor("float32", [1e30], new Uint8Array(0)));

                const t = ctx.onnx.tensor("float32", [1, 3], [0.1, 0.9, 0.2]);
                expectThrow("argmax-nan", () => t.argmax(NaN));
                expectThrow("argmax-inf", () => t.argmax(Infinity));
                expectThrow("argmax-huge", () => t.argmax(1e30));
                if (t.argmax(-1) !== 1) failures.push("argmax-valid");
                t.dispose();

                // Invalid whisperMel & fbank parameters must throw cleanly.
                const pcm = new Uint8Array(3200);
                expectThrow("mel-sr-0", () => ctx.audio.whisperMel(pcm, { sampleRate: 0 }));
                expectThrow("mel-sr-nan", () => ctx.audio.whisperMel(pcm, { sampleRate: NaN }));
                expectThrow("mel-nfft-neg", () => ctx.audio.whisperMel(pcm, { nFft: -8 }));
                expectThrow("mel-nfft-huge", () => ctx.audio.whisperMel(pcm, { nFft: 100000 }));
                expectThrow("mel-hop-neg", () => ctx.audio.whisperMel(pcm, { hopSamples: -10 }));
                expectThrow("mel-bins-0", () => ctx.audio.whisperMel(pcm, { numMelBins: 0 }));
                expectThrow("mel-bins-huge", () => ctx.audio.whisperMel(pcm, { numMelBins: 10000 }));
                const melOk = ctx.audio.whisperMel(pcm, { sampleRate: 16000, nFft: 400, hopSamples: 160, numMelBins: 80 });
                if (melOk.numFrames <= 0) failures.push("mel-valid");

                expectThrow("fbank-nfft-huge", () => ctx.audio.createFbank({ nFft: 100000 }));
                expectThrow("fbank-pre-nan", () => ctx.audio.createFbank({ preemphasis: NaN }));
                expectThrow("fbank-bins-0", () => ctx.audio.createFbank({ numMelBins: 0 }));

                return failures.length === 0 ? "ok" : ("missed:" + failures.join(","));
              }
            };
          }
        });
        """
        let ev = try await Self.runUtterance(source: script, modelsDir: root)
        #expect(ev == .final("ok"))
    }

    /// Streaming HTK fbank with hopSamples > winSamples must handle arbitrary short PCM chunks
    /// without out-of-bounds removal and match single-shot framing sample-for-sample.
    @Test func htkFbankHopLargerThanWindowHandlesShortChunks() async throws {
        let totalSamples = 640
        var pcm = Data(capacity: totalSamples * 2)
        for i in 0..<totalSamples {
            let sample = Int16(clamping: Int(sin(Double(i) * 0.13) * 12_000.0))
            var le = sample.littleEndian
            withUnsafeBytes(of: &le) { pcm.append(contentsOf: $0) }
        }

        let reference = VoiceHTKFbank(
            sampleRate: 16_000, winSamples: 100, hopSamples: 160,
            nFft: 128, numMelBins: 16, appendEnergy: true, preemphasis: 0.97, cmsWindow: 8
        )
        let refResult = reference.push(pcmBytes: pcm)
        #expect(refResult.numFrames == 4)

        let streamed = VoiceHTKFbank(
            sampleRate: 16_000, winSamples: 100, hopSamples: 160,
            nFft: 128, numMelBins: 16, appendEnergy: true, preemphasis: 0.97, cmsWindow: 8
        )
        // Chunk sizes cross window/hop boundaries, including chunks shorter than the pending skip.
        let chunkSampleCounts = [120, 30, 50, 70, 90, 20, 110, 150]
        var offset = 0
        var streamedFrames: [Float] = []
        var streamedCount = 0
        for count in chunkSampleCounts {
            let end = min(totalSamples, offset + count)
            let slice = pcm.subdata(in: (offset * 2)..<(end * 2))
            let part = streamed.push(pcmBytes: slice)
            streamedFrames.append(contentsOf: part.frames)
            streamedCount += part.numFrames
            offset = end
        }
        #expect(streamedCount == refResult.numFrames)
        #expect(streamedFrames == refResult.frames)

        // Reset clears pending skip as well as buffered samples and CMS history.
        streamed.reset()
        let afterReset = streamed.push(pcmBytes: pcm)
        #expect(afterReset.numFrames == refResult.numFrames)
        #expect(afterReset.frames == refResult.frames)

        // Also verify through the JS bridge with hopSamples > winSamples.
        let root = try Self.tempDir()
        defer { try? FileManager.default.removeItem(at: root) }
        let jsScript = """
        defineVoiceService({
          name: "大步长分帧测试",
          audio: { format: "wav", sampleRate: 16000 },
          async start(ctx) {
            return {
              async finish() {
                const fb = ctx.audio.createFbank({
                  sampleRate: 16000, winSamples: 100, hopSamples: 160, nFft: 128, numMelBins: 16, cmsWindow: 8
                });
                const r1 = fb.push(new Uint8Array(240)); // 120 samples -> 1 frame, skip 40
                const r2 = fb.push(new Uint8Array(60));  // 30 samples -> 0 frames, skip 10
                const r3 = fb.push(new Uint8Array(260)); // 130 samples -> 1 frame, skip 40
                fb.reset();
                const r4 = fb.push(new Uint8Array(200)); // 100 samples -> 1 frame
                return [r1.numFrames, r2.numFrames, r3.numFrames, r4.numFrames].join(",");
              }
            };
          }
        });
        """
        let ev = try await Self.runUtterance(source: jsScript, modelsDir: root)
        #expect(ev == .final("1,0,1,1"))
    }

    private static func tempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("orzen-onnx-limits-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private static func runUtterance(source: String, modelsDir: URL) async throws -> VoiceEvent {
        let manifest = try VoiceCustomRuntime.inspect(source: source)
        let runtime = VoiceCustomRuntime(idleTimeoutSeconds: 10)
        defer { runtime.teardown() }
        return await withCheckedContinuation { cont in
            let lock = NSLock()
            var resumed = false
            var session: VoiceCustomSession? = try? runtime.openSession(
                sampleRate: 16_000,
                manifest: manifest,
                source: source,
                config: [:],
                storage: VoiceMemoryStateStore(),
                modelsDir: modelsDir
            ) { event in
                switch event {
                case .final, .failure:
                    let go: Bool = lock.withLock {
                        if resumed { return false }
                        resumed = true
                        return true
                    }
                    if go { cont.resume(returning: event) }
                case .partial, .status, .full:
                    break
                }
            }
            let samples = [Float](repeating: 0, count: 1_600)
            samples.withUnsafeBufferPointer { buf in
                if let base = buf.baseAddress { session?.push(base, count: buf.count) }
            }
            session?.finish()
            session = nil
        }
    }
}
