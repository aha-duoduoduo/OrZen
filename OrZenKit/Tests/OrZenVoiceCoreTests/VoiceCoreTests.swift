import AVFoundation
import CryptoKit
import Foundation
import Network
import OrZenVoiceCore
import Testing

@Suite("OrZenVoiceCore")
struct VoiceCoreTests {
    // MARK: 1. Audio Pipeline (Opus + WAV + Lead Silence)

    @Test func opusAndWAVPipeline() throws {
        // Generate 1 second of 48 kHz mono Float32 sine wave (440 Hz).
        let rate = 48_000
        var samples = [Float](repeating: 0, count: rate)
        for i in 0..<rate {
            samples[i] = sin(2 * .pi * 440 * Float(i) / Float(rate)) * 0.4
        }

        // Opus mode: 16 kHz, 20 ms frames, 6 frames per batch, 200 ms lead silence (10 frames).
        let opusSpec = VoiceAudioSpec(format: .opus, sampleRate: 16_000, frameMs: 20, chunkFrames: 6, leadSilenceMs: 200, bitrate: 64_000)
        let opusFramer = try VoiceAudioFramer(inputSampleRate: Double(rate), spec: opusSpec)
        var chunks: [VoiceEncodedChunk] = []
        try samples.withUnsafeBufferPointer { ptr in
            chunks.append(contentsOf: try opusFramer.push(ptr.baseAddress!, count: ptr.count))
        }
        let flushed = try opusFramer.flush()
        if let tail = flushed.tail { chunks.append(tail) }

        var packetCount = 0
        for chunk in chunks {
            guard case .opus(let packets) = chunk else {
                Issue.record("expected opus chunk")
                return
            }
            for pkt in packets {
                #expect(!pkt.isEmpty)
                packetCount += 1
            }
        }
        // ~10 lead frames + ~50 audio frames = ~60 frames (tolerance for resampler filter delay).
        #expect(packetCount >= 55 && packetCount <= 65)
        #expect(flushed.wav == nil)

        // WAV mode: 16 kHz mono 16-bit PCM wrapped in RIFF/WAVE header.
        let wavSpec = VoiceAudioSpec(format: .wav, sampleRate: 16_000, frameMs: 20)
        let wavFramer = try VoiceAudioFramer(inputSampleRate: Double(rate), spec: wavSpec)
        try samples.withUnsafeBufferPointer { ptr in
            _ = try wavFramer.push(ptr.baseAddress!, count: ptr.count)
        }
        let wav = try #require(try wavFramer.flush().wav)
        #expect(wav.count > 44 + 30_000)
        #expect(String(decoding: wav[0..<4], as: UTF8.self) == "RIFF")
        #expect(String(decoding: wav[8..<12], as: UTF8.self) == "WAVE")
    }

    @Test func wavRecordingCapEmitsFullOnce() async throws {
        // Framer hits isFull at 5 minutes and caps WAV size exactly at 5 minutes of PCM.
        let framer = try VoiceAudioFramer(inputSampleRate: 16_000, spec: VoiceAudioSpec(format: .wav, sampleRate: 16_000, frameMs: 20))
        let oneSecond = [Float](repeating: 0.05, count: 16_000)
        try oneSecond.withUnsafeBufferPointer { buf in
            for i in 0..<301 {
                _ = try framer.push(buf.baseAddress!, count: buf.count)
                if i < 299 { #expect(!framer.isFull) }
            }
        }
        #expect(framer.isFull)
        let wav = try #require(try framer.flush().wav)
        let expectedBytes = 44 + 16_000 * 2 * 300
        #expect(wav.count == expectedBytes)

        // OpenAISpeechSession emits `.full` exactly once when the 5-minute cap is reached.
        let collector = EventCollector()
        let config = VoiceOpenAIConfig(baseURL: "http://127.0.0.1:1/v1", apiKey: "sk-test")
        let session = try OpenAISpeechSession(sampleRate: 16_000, config: config) { event in
            collector.append(event)
        }
        oneSecond.withUnsafeBufferPointer { buf in
            for _ in 0..<301 {
                session.push(buf.baseAddress!, count: buf.count)
            }
        }
        try await Task.sleep(for: .milliseconds(50))
        #expect(collector.fullCount() == 1)
        session.cancel()
    }

    // MARK: 2. Custom Service Manifest Inspection

    @Test func manifestInspectionWithAndWithoutFields() throws {
        // Zero-field adapter: ready immediately after import.
        let noFieldsScript = """
        defineVoiceService({
          name: "极速直连服务",
          audio: { format: "opus", sampleRate: 16000, frameMs: 20, chunkFrames: 6, leadSilenceMs: 200, bitrate: 64000, application: "audio" },
          keepAlive: true,
          async start(ctx) { return { async finish() { return ""; } }; }
        });
        """
        let m1 = try VoiceCustomRuntime.inspect(source: noFieldsScript)
        #expect(m1.name == "极速直连服务")
        #expect(m1.fields.isEmpty)
        #expect(m1.audio.format == .opus)
        #expect(m1.audio.chunkFrames == 6)
        #expect(m1.audio.leadSilenceMs == 200)
        #expect(m1.audio.bitrate == 64_000)
        #expect(m1.keepAlive == true)

        // Multi-field adapter: settings UI renders declared fields dynamically.
        let fieldsScript = """
        module.exports = {
          name: "多字段服务",
          fields: [
            { key: "apiKey", label: "密钥", type: "secret", required: true, placeholder: "sk-..." },
            { key: "region", label: "区域", type: "choice", default: "cn", choices: [{ value: "cn", label: "国内" }, { value: "us", label: "海外" }] },
            { key: "polish", label: "口语整理", type: "boolean", default: "true" }
          ],
          audio: { format: "pcm", sampleRate: 16000, chunkFrames: 5 },
          keepAlive: false,
          async start(ctx) { return { async finish() { return ""; } }; }
        };
        """
        let m2 = try VoiceCustomRuntime.inspect(source: fieldsScript)
        #expect(m2.name == "多字段服务")
        #expect(m2.fields.count == 3)
        #expect(m2.fields[0].type == .secret && m2.fields[0].required)
        #expect(m2.fields[1].type == .choice && m2.fields[1].choices.count == 2)
        #expect(m2.fields[2].type == .boolean && m2.fields[2].defaultValue == "true")
        #expect(m2.keepAlive == false)

        // Invalid script rejected cleanly.
        #expect(throws: VoiceServiceError.self) {
            _ = try VoiceCustomRuntime.inspect(source: "defineVoiceService({ name: 'broken' });")
        }
        #expect(throws: VoiceServiceError.self) {
            _ = try VoiceCustomRuntime.inspect(source: "function ( {")
        }
    }

    // MARK: 3. OpenAI Format End-to-End Against Local HTTP Server

    @Test func openAIFormatTranscription() async throws {
        let server = try LocalMockVoiceServer()
        defer { server.stop() }

        let config = VoiceOpenAIConfig(
            baseURL: "http://127.0.0.1:\(server.port)/v1",
            apiKey: "test-secret-123",
            model: "gpt-4o-mini-transcribe",
            language: "zh"
        )
        #expect(config.transcriptionURL()?.absoluteString == "http://127.0.0.1:\(server.port)/v1/audio/transcriptions")

        let collector = EventCollector()
        let session = try OpenAISpeechSession(sampleRate: 16_000, config: config) { event in
            collector.append(event)
        }
        let audio = [Float](repeating: 0.1, count: 8_000) // 0.5 seconds
        audio.withUnsafeBufferPointer { ptr in session.push(ptr.baseAddress!, count: ptr.count) }
        session.finish()

        let finalEvent = try await collector.waitForTerminal(timeoutSeconds: 5)
        #expect(finalEvent == .final("本地模拟转写完成"))

        let captured = server.lastHTTPRequest()
        #expect(captured?.path == "/v1/audio/transcriptions")
        #expect(captured?.headers["authorization"] == "Bearer test-secret-123")
        let bodyString = String(decoding: captured?.body ?? Data(), as: UTF8.self)
        #expect(bodyString.contains("name=\"model\"\r\n\r\ngpt-4o-mini-transcribe"))
        #expect(bodyString.contains("name=\"language\"\r\n\r\nzh"))
        #expect(bodyString.contains("RIFF"))
    }

    // MARK: 4. Custom Service Sandbox: Custom WS Headers, Subprotocol, Opus, HTTP, Crypto, Zlib, Storage & KeepAlive

    @Test func customServiceFullProtocolAndKeepAlive() async throws {
        let server = try LocalMockVoiceServer()
        defer { server.stop() }

        let runtime = VoiceCustomRuntime(idleTimeoutSeconds: 60)
        defer { runtime.teardown() }
        let storage = VoiceMemoryStateStore()

        // Exercises the full set of primitives required by desktop-client-style streaming protocols:
        // HTTP POST with custom User-Agent, persistent device storage, SHA-256/MD5/HMAC, gzip/deflate,
        // BigInt math, WebSocket with custom headers + Sec-WebSocket-Protocol, binary frames,
        // Opus 6-frame batching + lead silence, post-release polling sleep, and persistent WS reuse.
        let adapterScript = """
        let cachedSocket = null;

        defineVoiceService({
          name: "模拟流式协议",
          audio: { format: "opus", sampleRate: 16000, frameMs: 20, chunkFrames: 6, leadSilenceMs: 200, bitrate: 64000, application: "audio" },
          keepAlive: true,

          async prewarm(ctx) {
            if (!cachedSocket || !cachedSocket.isOpen) {
              cachedSocket = await ctx.ws.connect({
                url: "ws://127.0.0.1:\(server.port)/ws",
                headers: {
                  "User-Agent": "MockDesktopClient/2.2.3",
                  "proto-version": "v2",
                  "Sec-WebSocket-Protocol": "wxws_pb"
                }
              });
            }
          },

          async start(ctx) {
            // Verify crypto, hmac, zlib and BigInt primitives
            const sha = ctx.encoding.hexEncode(ctx.crypto.hash("sha256", ctx.encoding.utf8Encode("orzen")), true);
            const md5 = ctx.encoding.hexEncode(ctx.crypto.hash("md5", ctx.encoding.utf8Encode("orzen")), true);
            const mac = ctx.encoding.hexEncode(ctx.crypto.hmac("sha256", ctx.encoding.utf8Encode("k"), ctx.encoding.utf8Encode("v")), false);
            const gz = ctx.zlib.gzip(ctx.encoding.utf8Encode("hello-gzip"));
            const ungz = ctx.encoding.utf8Decode(ctx.zlib.gunzip(gz));
            const df = ctx.zlib.deflate(ctx.encoding.utf8Encode("hello-deflate"));
            const undf = ctx.encoding.utf8Decode(ctx.zlib.inflate(df));
            if (!sha || md5.length !== 32 || mac.length !== 64 || ungz !== "hello-gzip" || undf !== "hello-deflate") {
              throw new Error("基础算法校验失败");
            }
            const bigCheck = (1n << 128n) - (1n << 97n) - 1n;
            if (bigCheck <= 0n) throw new Error("BigInt 失败");

            // Register once via HTTP with custom User-Agent, then reuse from isolated storage
            let id = ctx.storage.get("identity");
            if (!id) {
              const reg = await ctx.http.request({
                url: "http://127.0.0.1:\(server.port)/register",
                method: "POST",
                headers: { "User-Agent": "MockDesktopClient/2.2.3", "Content-Type": "application/json" },
                body: JSON.stringify({ client: "desktop" })
              });
              id = reg.json();
              ctx.storage.set("identity", id);
            }

            if (!cachedSocket || !cachedSocket.isOpen) {
              cachedSocket = await ctx.ws.connect({
                url: "ws://127.0.0.1:\(server.port)/ws",
                headers: {
                  "User-Agent": "MockDesktopClient/2.2.3",
                  "proto-version": "v2",
                  "Sec-WebSocket-Protocol": "wxws_pb"
                }
              });
            }

            let batches = 0;
            let totalPackets = 0;
            return {
              async onAudio(packets) {
                batches += 1;
                totalPackets += packets.length;
                let size = 0;
                for (const p of packets) size += p.length;
                const payload = new Uint8Array([0x01, batches & 0xff, packets.length & 0xff, size & 0xff]);
                await cachedSocket.send(payload);
                const reply = await cachedSocket.recv(5000);
                const partialText = ctx.encoding.utf8Decode(reply.data);
                ctx.emitPartial(partialText);
              },
              async finish() {
                await ctx.sleep(20);
                await cachedSocket.send(new Uint8Array([0x02, totalPackets & 0xff]));
                const reply = await cachedSocket.recv(5000);
                return id.device + ":" + ctx.encoding.utf8Decode(reply.data);
              }
            };
          }
        });
        """

        let manifest = try VoiceCustomRuntime.inspect(source: adapterScript)
        #expect(manifest.fields.isEmpty)

        // Utterance 1 (with prewarm)
        runtime.prewarm(source: adapterScript, config: [:], storage: storage)
        try await Task.sleep(for: .milliseconds(150))

        let c1 = EventCollector()
        let s1 = try runtime.openSession(sampleRate: 16_000, manifest: manifest, source: adapterScript, config: [:], storage: storage) { c1.append($0) }
        let pcm = [Float](repeating: 0.2, count: 6_400) // 400 ms
        pcm.withUnsafeBufferPointer { s1.push($0.baseAddress!, count: $0.count) }
        s1.finish()

        let r1 = try await c1.waitForTerminal(timeoutSeconds: 5)
        guard case .final(let text1) = r1 else {
            Issue.record("expected final text on turn 1, got \(r1)")
            return
        }
        #expect(text1.hasPrefix("DEV-001:final-"))
        #expect(!c1.partials().isEmpty)

        // Verify custom headers & subprotocol actually arrived at the server!
        let wsHeaders = server.lastWSHeaders()
        #expect(wsHeaders["user-agent"] == "MockDesktopClient/2.2.3")
        #expect(wsHeaders["proto-version"] == "v2")
        #expect(wsHeaders["sec-websocket-protocol"] == "wxws_pb")
        #expect(server.wsUpgradeCount() == 1)
        #expect(server.registerCount() == 1)

        // Utterance 2: MUST reuse the warm WebSocket AND persisted identity (zero extra registration/handshake)!
        let c2 = EventCollector()
        let s2 = try runtime.openSession(sampleRate: 16_000, manifest: manifest, source: adapterScript, config: [:], storage: storage) { c2.append($0) }
        pcm.withUnsafeBufferPointer { s2.push($0.baseAddress!, count: $0.count) }
        s2.finish()

        let r2 = try await c2.waitForTerminal(timeoutSeconds: 5)
        guard case .final(let text2) = r2 else {
            Issue.record("expected final text on turn 2, got \(r2)")
            return
        }
        #expect(text2.hasPrefix("DEV-001:final-"))
        #expect(server.wsUpgradeCount() == 1)
        #expect(server.registerCount() == 1)
    }

    // MARK: 5. Required Field Validation

    @Test func missingRequiredCustomFieldFailsFast() throws {
        let script = """
        defineVoiceService({
          name: "需密钥服务",
          fields: [{ key: "apiKey", label: "密钥", type: "secret", required: true }],
          async start() { return { async finish() { return ""; } }; }
        });
        """
        let manifest = try VoiceCustomRuntime.inspect(source: script)
        let runtime = VoiceCustomRuntime()
        #expect(throws: VoiceServiceError.self) {
            _ = try runtime.openSession(sampleRate: 16_000, manifest: manifest, source: script, config: [:], storage: VoiceMemoryStateStore()) { _ in }
        }
    }

    // MARK: 6. Built-in Apple On-Device Speech Recognition (macOS synthesized WAV)

    @Test func appleOnDeviceSpeechOnSynthesizedChineseWAV() async throws {
        #if os(macOS)
        let sayPath = "/usr/bin/say"
        let afconvertPath = "/usr/bin/afconvert"
        guard FileManager.default.isExecutableFile(atPath: sayPath),
              FileManager.default.isExecutableFile(atPath: afconvertPath) else { return }

        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("orzen-voice-apple-\(UUID().uuidString)", isDirectory: true)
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
        try run(sayPath, ["-v", "Tingting", "-o", aiff.path, "蓝色的石头在周三唱歌"])
        try run(afconvertPath, ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", aiff.path, wav.path])

        let audioFile = try AVAudioFile(forReading: wav)
        let format = audioFile.processingFormat
        let frameCount = AVAudioFrameCount(audioFile.length)
        let buffer = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount))
        try audioFile.read(into: buffer)
        let samples = try #require(buffer.floatChannelData?[0])

        let collector = EventCollector()
        let session = AppleSpeechSession(sampleRate: format.sampleRate, locale: Locale(identifier: "zh-Hans")) { event in
            collector.append(event)
        }
        let step = 1_600 // 100ms chunks
        var offset = 0
        let total = Int(buffer.frameLength)
        while offset < total {
            let count = min(step, total - offset)
            session.push(samples.advanced(by: offset), count: count)
            offset += count
        }
        session.finish()

        let terminal = try await collector.waitForTerminal(timeoutSeconds: 15)
        guard case .final(let text) = terminal else {
            Issue.record("expected final on-device transcript, got \(terminal)")
            return
        }
        #expect(text.contains("蓝色") || text.contains("石头") || text.contains("唱歌"))
        #endif
    }
}

// MARK: - Test Helpers

final class EventCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var events: [VoiceEvent] = []
    private var terminal: VoiceEvent?
    private var waiters: [CheckedContinuation<VoiceEvent, Error>] = []

    func append(_ event: VoiceEvent) {
        let toResume: [CheckedContinuation<VoiceEvent, Error>] = lock.withLock {
            events.append(event)
            switch event {
            case .partial, .status, .full:
                return []
            case .final, .failure:
                terminal = event
                let w = waiters
                waiters.removeAll()
                return w
            }
        }
        for w in toResume { w.resume(returning: event) }
    }

    func partials() -> [String] {
        lock.withLock {
            events.compactMap { if case .partial(let s) = $0 { return s } else { return nil } }
        }
    }

    func fullCount() -> Int {
        lock.withLock {
            events.reduce(into: 0) { count, event in
                if case .full = event { count += 1 }
            }
        }
    }

    func waitForTerminal(timeoutSeconds: Double) async throws -> VoiceEvent {
        if let done = lock.withLock({ terminal }) { return done }
        return try await withCheckedThrowingContinuation { cont in
            let already: VoiceEvent? = lock.withLock {
                if let t = terminal { return t }
                waiters.append(cont)
                return nil
            }
            if let already {
                cont.resume(returning: already)
                return
            }
            DispatchQueue.global().asyncAfter(deadline: .now() + timeoutSeconds) { [weak self] in
                guard let self else { return }
                let timedOut: [CheckedContinuation<VoiceEvent, Error>] = self.lock.withLock {
                    guard self.terminal == nil else { return [] }
                    let w = self.waiters
                    self.waiters.removeAll()
                    return w
                }
                for w in timedOut { w.resume(throwing: VoiceServiceError("等待事件超时")) }
            }
        }
    }
}

/// Minimal local HTTP + RFC 6455 WebSocket server using `Network.NWListener` for real wire tests.
final class LocalMockVoiceServer: @unchecked Sendable {
    struct CapturedHTTP: Sendable {
        let method: String
        let path: String
        let headers: [String: String]
        let body: Data
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "orzen.voice.test.server")
    private let lock = NSLock()
    private var httpRequests: [CapturedHTTP] = []
    private var wsHeaders: [String: String] = [:]
    private var wsUpgrades = 0
    private var wsCloses = 0
    private var registrations = 0
    private(set) var port: UInt16 = 0

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state {
                ready.signal()
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.handle(connection: conn)
        }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success, let boundPort = listener.port?.rawValue, boundPort > 0 else {
            throw VoiceServiceError("本地测试服务启动失败")
        }
        port = boundPort
    }

    func stop() { listener.cancel() }
    func lastHTTPRequest() -> CapturedHTTP? { lock.withLock { httpRequests.last } }
    func lastWSHeaders() -> [String: String] { lock.withLock { wsHeaders } }
    func wsUpgradeCount() -> Int { lock.withLock { wsUpgrades } }
    func wsCloseCount() -> Int { lock.withLock { wsCloses } }
    func registerCount() -> Int { lock.withLock { registrations } }

    private func handle(connection: NWConnection) {
        connection.start(queue: queue)
        readHTTPRequest(connection: connection, buffer: Data())
    }

    private func readHTTPRequest(connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, _ in
            guard let self else { return }
            var buf = buffer
            if let data { buf.append(data) }
            let sep = Data("\r\n\r\n".utf8)
            guard let range = buf.range(of: sep) else {
                if !isComplete { self.readHTTPRequest(connection: connection, buffer: buf) }
                return
            }
            let headerData = buf[..<range.lowerBound]
            let bodyStart = range.upperBound
            let headerStr = String(decoding: headerData, as: UTF8.self)
            let lines = headerStr.components(separatedBy: "\r\n")
            let parts = (lines.first ?? "").split(separator: " ")
            let method = parts.count > 0 ? String(parts[0]) : "GET"
            let path = parts.count > 1 ? String(parts[1]) : "/"
            var headers: [String: String] = [:]
            for line in lines.dropFirst() {
                if let colon = line.firstIndex(of: ":") {
                    let k = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                    let v = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                    headers[k] = v
                }
            }
            let contentLength = Int(headers["content-length"] ?? "0") ?? 0
            let currentBody = Data(buf[bodyStart...])
            if currentBody.count < contentLength && !isComplete {
                self.readHTTPRequest(connection: connection, buffer: buf)
                return
            }
            let body = Data(currentBody.prefix(contentLength))

            if headers["upgrade"]?.lowercased() == "websocket", let wsKey = headers["sec-websocket-key"] {
                let trailing = Data(buf[bodyStart...])
                if path == "/slow-ws" {
                    self.queue.asyncAfter(deadline: .now() + .milliseconds(700)) { [weak self] in
                        self?.acceptWebSocket(connection: connection, headers: headers, key: wsKey, trailing: trailing)
                    }
                } else {
                    self.acceptWebSocket(connection: connection, headers: headers, key: wsKey, trailing: trailing)
                }
                return
            }

            let captured = CapturedHTTP(method: method, path: path, headers: headers, body: body)
            self.lock.withLock {
                self.httpRequests.append(captured)
                if path == "/register" { self.registrations += 1 }
            }
            let contentType: String
            let payloadText: String
            switch path {
            case "/register":
                contentType = "application/json"
                payloadText = #"{"device":"DEV-001","uin":"42"}"#
            case "/ping":
                contentType = "application/json"
                payloadText = #"{"method":"\#(method)"}"#
            case "/html/audio/transcriptions":
                contentType = "text/html"
                payloadText = "<!DOCTYPE html><html><body>Gateway Page</body></html>"
            case "/err200/audio/transcriptions":
                contentType = "application/json"
                payloadText = #"{"error":{"message":"无效密钥"}}"#
            case "/notext/audio/transcriptions":
                contentType = "application/json"
                payloadText = #"{"ok":true}"#
            default:
                contentType = "application/json"
                payloadText = #"{"text":"本地模拟转写完成"}"#
            }
            let respBytes = Data(payloadText.utf8)
            let resp = "HTTP/1.1 200 OK\r\nContent-Type: \(contentType)\r\nContent-Length: \(respBytes.count)\r\nConnection: close\r\n\r\n"
            var full = Data(resp.utf8)
            full.append(respBytes)
            connection.send(content: full, completion: .contentProcessed { _ in connection.cancel() })
        }
    }

    private func acceptWebSocket(connection: NWConnection, headers: [String: String], key: String, trailing: Data) {
        lock.withLock {
            wsUpgrades += 1
            wsHeaders = headers
        }
        let magic = key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        let accept = Data(Insecure.SHA1.hash(data: Data(magic.utf8))).base64EncodedString()
        var response = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n"
        if let proto = headers["sec-websocket-protocol"]?.split(separator: ",").first?.trimmingCharacters(in: .whitespaces), !proto.isEmpty {
            response += "Sec-WebSocket-Protocol: \(proto)\r\n"
        }
        response += "\r\n"
        connection.send(content: Data(response.utf8), completion: .contentProcessed { [weak self] err in
            guard err == nil else { return }
            self?.readWSFrames(connection: connection, buffer: trailing)
        })
    }

    private func readWSFrames(connection: NWConnection, buffer: Data) {
        var buf = buffer
        while let (opcode, payload, consumed) = Self.parseClientWSFrame(buf) {
            buf.removeFirst(consumed)
            if opcode == 0x8 {
                lock.withLock { wsCloses += 1 }
                connection.cancel()
                return
            }
            if opcode == 0x2, let first = payload.first {
                let replyText: String
                if first == 0x01, payload.count >= 2 {
                    replyText = "part-\(payload[1])"
                } else {
                    let count = payload.count >= 2 ? Int(payload[1]) : 0
                    replyText = "final-\(count)"
                }
                let frame = Self.makeServerBinaryFrame(Data(replyText.utf8))
                connection.send(content: frame, completion: .contentProcessed { _ in })
            }
        }
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            if error != nil || (isComplete && (data == nil || data!.isEmpty)) {
                self.lock.withLock { self.wsCloses += 1 }
                connection.cancel()
                return
            }
            var next = buf
            if let data { next.append(data) }
            if !isComplete || !next.isEmpty {
                self.readWSFrames(connection: connection, buffer: next)
            }
        }
    }

    private static func parseClientWSFrame(_ data: Data) -> (opcode: UInt8, payload: Data, consumed: Int)? {
        guard data.count >= 2 else { return nil }
        let b0 = data[data.startIndex]
        let b1 = data[data.startIndex + 1]
        let opcode = b0 & 0x0F
        let masked = (b1 & 0x80) != 0
        var len = Int(b1 & 0x7F)
        var idx = 2
        if len == 126 {
            guard data.count >= idx + 2 else { return nil }
            len = (Int(data[data.startIndex + idx]) << 8) | Int(data[data.startIndex + idx + 1])
            idx += 2
        } else if len == 127 {
            guard data.count >= idx + 8 else { return nil }
            len = 0
            for i in 0..<8 { len = (len << 8) | Int(data[data.startIndex + idx + i]) }
            idx += 8
        }
        let maskLen = masked ? 4 : 0
        guard data.count >= idx + maskLen + len else { return nil }
        var payload = Data(data[(data.startIndex + idx + maskLen)..<(data.startIndex + idx + maskLen + len)])
        if masked {
            let maskStart = data.startIndex + idx
            for i in 0..<payload.count {
                payload[i] ^= data[maskStart + (i % 4)]
            }
        }
        return (opcode, payload, idx + maskLen + len)
    }

    private static func makeServerBinaryFrame(_ payload: Data) -> Data {
        var out = Data()
        out.append(0x82) // FIN + binary opcode
        if payload.count < 126 {
            out.append(UInt8(payload.count))
        } else if payload.count <= 65_535 {
            out.append(126)
            out.append(UInt8((payload.count >> 8) & 0xFF))
            out.append(UInt8(payload.count & 0xFF))
        }
        out.append(payload)
        return out
    }
}
