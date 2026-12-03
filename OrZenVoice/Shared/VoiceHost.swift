import AVFoundation
import Foundation
import OrZenKit

/// Voice input recognized on a machine's Host by a plugin there (the Host's `voice` extension,
/// docs/voice-plugins.md): the machine chosen in this device's settings, else the first. The
/// plugin starts as the press begins; the sound goes as it is spoken, 16 kHz mono 16-bit, a
/// tenth of a second at a time; the words come back as the plugin writes them.
@MainActor
enum HostVoice {
    /// Started by a press, for the hold that may follow it.
    private static var waiting: HostVoiceSession?

    /// The machine that recognizes.
    static func machine(in app: AppModel?) -> HostModel? {
        guard let app else { return nil }
        return VoicePreferences.machine.flatMap { app.host($0) } ?? app.hosts.first
    }

    static func prewarm(app: AppModel?) {
        guard waiting == nil, let host = machine(in: app), !host.isOffline else { return }
        let session = HostVoiceSession(connection: host.connection)
        waiting = session
        // A press that was a tap: what it started goes.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            guard waiting === session else { return }
            waiting = nil
            session.cancel()
        }
    }

    static func open(app: AppModel?, onEvent: @escaping VoiceEvent.Handler) -> Result<VoiceRecognizer, VoiceUnavailable> {
        guard let host = machine(in: app) else { return .failure(VoiceUnavailable(reason: String(localized: "没有可以识别的主机"))) }
        if host.isOffline { return .failure(VoiceUnavailable(reason: String(localized: "\(host.name) 现在连不上"))) }
        let session: HostVoiceSession
        if let ready = waiting, ready.connection === host.connection {
            session = ready
        } else {
            waiting?.cancel()
            session = HostVoiceSession(connection: host.connection)
        }
        waiting = nil
        session.listen(onEvent)
        return .success { rate in session.take(rate: rate) ? session : nil }
    }

    /// The Host's word about a session (`HostModel`'s pushes of the `voice` extension).
    static func pushed(_ event: String, _ data: JSONValue?) {
        guard let id = data?["session"]?.string, let session = HostVoiceSession.live[id] else { return }
        switch event {
        case "text": session.tell(.partial(data?["text"]?.string ?? ""))
        case "done": session.tell(.final(data?["text"]?.string ?? ""))
        case "failed": session.tell(.failure(data?["error"]?.string ?? ""))
        default: break
        }
    }
}

/// One hold on a Host's plugin. The samples come on the capture's queue, are made 16 kHz 16-bit
/// there and gathered; the main thread sends what has gathered every tenth of a second.
final class HostVoiceSession: VoiceRecognition, @unchecked Sendable {
    /// The sessions the Host may still speak of, by id.
    @MainActor static var live: [String: HostVoiceSession] = [:]

    let id = UUID().uuidString
    @MainActor let connection: HostConnection
    @MainActor private var onEvent: VoiceEvent.Handler?
    /// Events before anyone listened (the plugin failing to start during the press).
    @MainActor private var early: [VoiceEvent] = []
    @MainActor private var timer: Timer?
    @MainActor private var over = false
    private let lock = NSLock()
    private var resampler: Resampler?
    private var gathered = Data()

    @MainActor init(connection: HostConnection) {
        self.connection = connection
        Self.live[id] = self
        let plugin = VoicePreferences.plugin.map(JSONValue.string) ?? .null
        Task { [weak self, id] in
            do {
                try await connection.send("voice.start", ["session": .string(id), "plugin": plugin])
            } catch {
                self?.tell(.failure((error as? HostErrorBody)?.message ?? error.localizedDescription))
            }
        }
    }

    @MainActor func listen(_ handler: @escaping VoiceEvent.Handler) {
        onEvent = handler
        for event in early { handler(event) }
        early = []
        guard !over else { return }
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.send() }
        }
    }

    /// The microphone's rate; false when its sound cannot be made what the plugin reads.
    func take(rate: Double) -> Bool {
        guard let resampler = Resampler(rate: rate) else { return false }
        lock.withLock { self.resampler = resampler }
        return true
    }

    func push(_ samples: UnsafePointer<Float>, count: Int) {
        lock.withLock {
            guard let resampler else { return }
            gathered.append(resampler.convert(samples, count: count))
        }
    }

    func finish() {
        DispatchQueue.main.async { MainActor.assumeIsolated { self.end() } }
    }

    func cancel() {
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard !self.over else { return }
                self.close()
                Task { try? await self.connection.send("voice.cancel", ["session": .string(self.id)]) }
            }
        }
    }

    @MainActor private func send() {
        let chunk = lock.withLock {
            defer { gathered.removeAll(keepingCapacity: true) }
            return gathered
        }
        guard !chunk.isEmpty, !over else { return }
        // Sent in order: each call goes out as its task starts, and the main actor starts them in turn.
        Task { [connection, id] in try? await connection.send("voice.audio", ["session": .string(id), "data": .string(chunk.base64EncodedString())]) }
    }

    @MainActor private func end() {
        guard !over else { return }
        send()
        timer?.invalidate()
        timer = nil
        Task { [connection, id] in try? await connection.send("voice.end", ["session": .string(id)]) }
        // The machine gone meanwhile says nothing more: the hold is not left waiting.
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
            self?.tell(.failure(String(localized: "主机没有回应")))
        }
    }

    @MainActor func tell(_ event: VoiceEvent) {
        guard !over else { return }
        if case .partial = event {} else { close() }
        guard let onEvent else { return early.append(event) }
        onEvent(event)
    }

    @MainActor private func close() {
        over = true
        timer?.invalidate()
        timer = nil
        Self.live[id] = nil
    }
}

/// Mono float samples at the microphone's rate into 16 kHz 16-bit ones.
private final class Resampler {
    private let input: AVAudioFormat
    private let output: AVAudioFormat
    private let converter: AVAudioConverter
    private let ratio: Double

    init?(rate: Double) {
        guard rate > 0,
              let input = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
              let output = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: input, to: output) else { return nil }
        self.input = input
        self.output = output
        self.converter = converter
        ratio = 16_000 / rate
    }

    func convert(_ samples: UnsafePointer<Float>, count: Int) -> Data {
        guard count > 0, let source = AVAudioPCMBuffer(pcmFormat: input, frameCapacity: AVAudioFrameCount(count)),
              let target = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: AVAudioFrameCount(Double(count) * ratio) + 32) else { return Data() }
        source.floatChannelData![0].update(from: samples, count: count)
        source.frameLength = AVAudioFrameCount(count)
        var given = false
        var error: NSError?
        converter.convert(to: target, error: &error) { _, status in
            if given {
                status.pointee = .noDataNow
                return nil
            }
            given = true
            status.pointee = .haveData
            return source
        }
        guard error == nil, let data = target.int16ChannelData else { return Data() }
        return Data(bytes: data[0], count: Int(target.frameLength) * 2)
    }
}
