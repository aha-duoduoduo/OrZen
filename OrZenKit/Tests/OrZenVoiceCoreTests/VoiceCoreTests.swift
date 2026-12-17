import AVFoundation
import CryptoKit
import Foundation
import Network
import OrZenVoiceCore
import Testing

final class VoiceMemoryStateStore: VoiceStateStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String] = [:]

    func read(_ key: String) -> String? { lock.withLock { values[key] } }
    func write(_ value: String, for key: String) { lock.withLock { values[key] = value } }
    func remove(_ key: String) { lock.withLock { _ = values.removeValue(forKey: key) } }
    func removeAll() { lock.withLock { values.removeAll() } }
}

@Suite("OrZenVoiceCore")
struct VoiceCoreTests {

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
