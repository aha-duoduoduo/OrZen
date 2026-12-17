import Foundation
import OrZenVoiceCore
import Testing

@Suite("OrZenVoiceCoreRegressions")
struct VoiceRegressionTests {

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
}
