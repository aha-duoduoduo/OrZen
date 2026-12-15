import AVFoundation
import Foundation
import OrZenVoiceCore
import Testing

@Suite("OrZenVoiceCoreRegressions")
struct VoiceRegressionTests {
    // MARK: 1. Custom session released immediately after finish() (review #1)

    @Test func customSessionDeliversFinalWhenCallerDropsReferenceAfterFinish() async throws {
        let server = try LocalMockVoiceServer()
        defer { server.stop() }

        let runtime = VoiceCustomRuntime(idleTimeoutSeconds: 60)
        defer { runtime.teardown() }

        let script = """
        defineVoiceService({
          name: "松手释放回归",
          audio: { format: "wav", sampleRate: 16000 },
          async start(ctx) {
            return {
              async finish(wav) {
                const resp = await ctx.http.request({
                  url: "http://127.0.0.1:\(server.port)/v1/audio/transcriptions",
                  method: "POST",
                  body: wav
                });
                return resp.json().text;
              }
            };
          }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)
        let collector = EventCollector()

        // Mirrors VoiceDictation releasing the session immediately after finish().
        do {
            let session = try runtime.openSession(
                sampleRate: 16_000,
                manifest: manifest,
                source: script,
                config: [:],
                storage: VoiceMemoryStateStore()
            ) { collector.append($0) }
            let pcm = [Float](repeating: 0.15, count: 6_400)
            pcm.withUnsafeBufferPointer { session.push($0.baseAddress!, count: $0.count) }
            session.finish()
        }

        let terminal = try await collector.waitForTerminal(timeoutSeconds: 3)
        #expect(terminal == .final("本地模拟转写完成"))
    }

    // MARK: 2. OpenAI session released immediately after finish() (review #2)

    @Test func openAISessionDeliversFinalWhenCallerDropsReferenceAfterFinish() async throws {
        let server = try LocalMockVoiceServer()
        defer { server.stop() }

        let config = VoiceOpenAIConfig(
            baseURL: "http://127.0.0.1:\(server.port)/v1",
            apiKey: "test-key",
            model: "gpt-4o-mini-transcribe",
            language: "zh"
        )
        let pcm = [Float](repeating: 0.15, count: 6_400)

        for _ in 0..<8 {
            let collector = EventCollector()
            do {
                let session = try OpenAISpeechSession(sampleRate: 16_000, config: config) { collector.append($0) }
                pcm.withUnsafeBufferPointer { session.push($0.baseAddress!, count: $0.count) }
                session.finish()
            }
            let terminal = try await collector.waitForTerminal(timeoutSeconds: 2.5)
            #expect(terminal == .final("本地模拟转写完成"))
        }
    }

    // MARK: 3. Sandbox HTTP/WS defaults when method or timeoutMs omitted (review #3)

    @Test func sandboxNetworkDefaultsWorkWithoutMethodOrTimeout() async throws {
        let server = try LocalMockVoiceServer()
        defer { server.stop() }

        let runtime = VoiceCustomRuntime(idleTimeoutSeconds: 60)
        defer { runtime.teardown() }

        let script = """
        defineVoiceService({
          name: "默认参数回归",
          audio: { format: "wav", sampleRate: 16000 },
          async start(ctx) {
            return {
              async finish() {
                const ping = await ctx.http.request({
                  url: "http://127.0.0.1:\(server.port)/ping"
                });
                const method = ping.json().method;
                const ws = await ctx.ws.connect({
                  url: "ws://127.0.0.1:\(server.port)/slow-ws"
                });
                await ws.send(new Uint8Array([0x02, 7]));
                const reply = await ws.recv(5000);
                ws.close();
                return method + ":" + ctx.encoding.utf8Decode(reply.data);
              }
            };
          }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)
        let collector = EventCollector()
        do {
            let session = try runtime.openSession(
                sampleRate: 16_000,
                manifest: manifest,
                source: script,
                config: [:],
                storage: VoiceMemoryStateStore()
            ) { collector.append($0) }
            session.finish()
        }

        let terminal = try await collector.waitForTerminal(timeoutSeconds: 5)
        #expect(terminal == .final("GET:final-7"))
        #expect(server.lastHTTPRequest()?.method == "GET")
    }

    // MARK: 4. Teardown mid-utterance notifies session and preserves idle release (review #4)

    @Test func teardownNotifiesActiveCustomSessionAndPreservesIdleCleanup() async throws {
        let server = try LocalMockVoiceServer()
        defer { server.stop() }

        let runtime = VoiceCustomRuntime(idleTimeoutSeconds: 0.35)
        defer { runtime.teardown() }
        let storage = VoiceMemoryStateStore()

        let script = """
        let sock = null;
        defineVoiceService({
          name: "中断与空闲释放回归",
          audio: { format: "wav", sampleRate: 16000 },
          keepAlive: true,
          async start(ctx) {
            if (!sock || !sock.isOpen) {
              sock = await ctx.ws.connect({ url: "ws://127.0.0.1:\(server.port)/ws" });
            }
            return {
              async finish() {
                await sock.send(new Uint8Array([0x02, 3]));
                const reply = await sock.recv(5000);
                return ctx.encoding.utf8Decode(reply.data);
              }
            };
          }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)

        // Utterance 1: torn down mid-recognition must emit a failure instead of hanging.
        let c1 = EventCollector()
        let s1 = try runtime.openSession(sampleRate: 16_000, manifest: manifest, source: script, config: [:], storage: storage) { c1.append($0) }
        try await Task.sleep(for: .milliseconds(150))
        runtime.teardown()
        let r1 = try await c1.waitForTerminal(timeoutSeconds: 2)
        guard case .failure = r1 else {
            Issue.record("expected failure on teardown, got \(r1)")
            return
        }
        s1.finish() // Late finish after teardown must stay harmless.

        // Utterance 2: completes normally; idle timeout (0.35s) must STILL close the socket afterwards.
        let c2 = EventCollector()
        do {
            let s2 = try runtime.openSession(sampleRate: 16_000, manifest: manifest, source: script, config: [:], storage: storage) { c2.append($0) }
            s2.finish()
        }
        let r2 = try await c2.waitForTerminal(timeoutSeconds: 3)
        #expect(r2 == .final("final-3"))

        let upgrades = server.wsUpgradeCount()
        try await Task.sleep(for: .milliseconds(700))
        #expect(server.wsCloseCount() >= upgrades)
    }

    // MARK: 6. OpenAI rejects HTML or JSON without "text" even on HTTP 200 (review #6)

    @Test func openAIRejectsHTMLAndMissingTextOnHTTP200() async throws {
        let server = try LocalMockVoiceServer()
        defer { server.stop() }
        let pcm = [Float](repeating: 0.15, count: 6_400)

        let cases: [(path: String, expectedFragment: String?)] = [
            ("/html", nil),
            ("/err200", "无效密钥"),
            ("/notext", nil)
        ]

        for item in cases {
            let config = VoiceOpenAIConfig(
                baseURL: "http://127.0.0.1:\(server.port)\(item.path)",
                apiKey: "test-key",
                model: "gpt-4o-mini-transcribe"
            )
            let collector = EventCollector()
            do {
                let session = try OpenAISpeechSession(sampleRate: 16_000, config: config) { collector.append($0) }
                pcm.withUnsafeBufferPointer { session.push($0.baseAddress!, count: $0.count) }
                session.finish()
            }
            let terminal = try await collector.waitForTerminal(timeoutSeconds: 3)
            guard case .failure(let message) = terminal else {
                Issue.record("expected failure for \(item.path), got \(terminal)")
                continue
            }
            if let fragment = item.expectedFragment {
                #expect(message.contains(fragment))
            }
        }
    }

    // MARK: 4b. Background teardownWhenIdle lets active finish settle, then closes immediately

    @Test func teardownWhenIdleLetsActiveUtteranceFinishThenDisposes() async throws {
        let server = try LocalMockVoiceServer()
        defer { server.stop() }

        let runtime = VoiceCustomRuntime(idleTimeoutSeconds: 60)
        defer { runtime.teardown() }
        let storage = VoiceMemoryStateStore()

        let script = """
        let sock = null;
        defineVoiceService({
          name: "后台完成回归",
          audio: { format: "wav", sampleRate: 16000 },
          keepAlive: true,
          async start(ctx) {
            if (!sock || !sock.isOpen) {
              sock = await ctx.ws.connect({ url: "ws://127.0.0.1:\(server.port)/ws" });
            }
            return {
              async finish() {
                await ctx.sleep(150);
                await sock.send(new Uint8Array([0x02, 9]));
                const reply = await sock.recv(5000);
                return ctx.encoding.utf8Decode(reply.data);
              }
            };
          }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)
        let collector = EventCollector()

        do {
            let session = try runtime.openSession(
                sampleRate: 16_000,
                manifest: manifest,
                source: script,
                config: [:],
                storage: storage
            ) { collector.append($0) }
            try await Task.sleep(for: .milliseconds(80))
            session.finish()
        }
        // Enter background mid-finish: utterance must still complete, then socket closes immediately.
        runtime.teardownWhenIdle()

        let terminal = try await collector.waitForTerminal(timeoutSeconds: 3)
        #expect(terminal == .final("final-9"))

        try await Task.sleep(for: .milliseconds(250))
        #expect(server.wsCloseCount() >= server.wsUpgradeCount())
    }

    // MARK: 7. Built-in speech keeps >15s pre-ready audio and survives caller release (review #7)

    @Test func appleSpeechKeepsAudioPast15SecondsAndSurvivesCallerRelease() async throws {
        #if os(macOS)
        let sayPath = "/usr/bin/say"
        let afconvertPath = "/usr/bin/afconvert"
        guard FileManager.default.isExecutableFile(atPath: sayPath),
              FileManager.default.isExecutableFile(atPath: afconvertPath) else { return }

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("orzen-voice-long-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let aiff = dir.appendingPathComponent("say.aiff")
        let wav = dir.appendingPathComponent("say.wav")
        func run(_ path: String, _ args: [String]) throws {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: path)
            proc.arguments = args
            try proc.run()
            proc.waitUntilExit()
            guard proc.terminationStatus == 0 else { throw VoiceServiceError("命令退出码 \(proc.terminationStatus)") }
        }
        try run(sayPath, ["-v", "Tingting", "-o", aiff.path, "橘子跑过了第七座桥"])
        try run(afconvertPath, ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff.path, wav.path])

        let audioFile = try AVAudioFile(forReading: wav)
        let format = audioFile.processingFormat
        let frameCount = AVAudioFrameCount(audioFile.length)
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount))
        try audioFile.read(into: buffer)
        let samples = try #require(buffer.floatChannelData?[0])

        let collector = EventCollector()
        // Push 16 seconds of leading silence + the spoken phrase synchronously before prepareModule()
        // finishes, call finish(), and drop the session reference immediately.
        do {
            let session = AppleSpeechSession(sampleRate: format.sampleRate, locale: Locale(identifier: "zh-Hans")) { event in
                collector.append(event)
            }
            let silence = [Float](repeating: 0, count: Int(format.sampleRate) * 16)
            silence.withUnsafeBufferPointer { session.push($0.baseAddress!, count: $0.count) }
            session.push(samples, count: Int(buffer.frameLength))
            session.finish()
        }

        let terminal = try await collector.waitForTerminal(timeoutSeconds: 20)
        guard case .final(let text) = terminal else {
            Issue.record("expected final on-device transcript past 15s, got \(terminal)")
            return
        }
        #expect(text.contains("橘子") || text.contains("七") || text.contains("桥"))
        #endif
    }
}
