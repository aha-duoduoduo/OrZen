import AVFoundation
import Foundation

/// The microphone as mono float samples, with how loud it is. For tests, a sound file named by
/// the launch argument `-OrZenVoiceFile <path>` stands in for it, played at its own pace and the
/// rest given at once when stopped, so a short hold recognizes all of it.
final class VoiceRecorder: @unchecked Sendable {
    typealias Samples = @Sendable (UnsafePointer<Float>, Int) -> Void
    /// 0 for silence to 1 for loud speech.
    typealias Level = @Sendable (Float) -> Void

    private let engine = AVAudioEngine()
    private var file: FilePlayer?
    /// The microphone's samples are being taken.
    private var tapped = false

    init() {
        if let path = Self.testFile { file = FilePlayer(url: URL(fileURLWithPath: path)) }
    }

    #if ORZEN_TEST_HOOKS
    private static var testFile: String? { UserDefaults.standard.string(forKey: "OrZenVoiceFile") }
    #else
    private static let testFile: String? = nil
    #endif

    /// The test's sound file needs no microphone.
    static var permission: AVAudioApplication.recordPermission {
        testFile != nil ? .granted : AVAudioApplication.shared.recordPermission
    }

    static func requestPermission() async -> Bool { await AVAudioApplication.requestRecordPermission() }

    /// Readies the microphone (on the phone, the audio session for recording, which the input's
    /// format depends on) and says the sample rate the samples will come at; 0 without one.
    /// It can take a moment: not on the main thread.
    func prepare() throws -> Double {
        if let file { return file.rate }
        #if os(iOS)
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.playAndRecord, mode: .default, options: [.duckOthers, .defaultToSpeaker, .allowBluetoothHFP])
        try audio.setActive(true)
        #endif
        return engine.inputNode.outputFormat(forBus: 0).sampleRate
    }

    /// After `prepare`.
    func start(samples: @escaping Samples, level: @escaping Level) throws {
        if let file {
            file.play(samples: samples, level: level)
            return
        }
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            guard let channel = buffer.floatChannelData?[0] else { return }
            let count = Int(buffer.frameLength)
            samples(channel, count)
            level(Self.level(channel, count))
        }
        tapped = true
        engine.prepare()
        do {
            try engine.start()
        } catch {
            removeTap()
            throw error
        }
    }

    /// The tap goes only once it is on: a start that failed before it stops with nothing to take off.
    private func removeTap() {
        guard tapped else { return }
        tapped = false
        engine.inputNode.removeTap(onBus: 0)
    }

    func stop() {
        if let file {
            file.stop()
            return
        }
        removeTap()
        engine.stop()
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    /// Loudness from -50 dB (silence) to -10 dB, as 0 to 1.
    static func level(_ samples: UnsafePointer<Float>, _ count: Int) -> Float {
        guard count > 0 else { return 0 }
        var sum: Float = 0
        for index in 0..<count { sum += samples[index] * samples[index] }
        let decibels = 10 * log10(max(sum / Float(count), 1e-10))
        return min(max((decibels + 50) / 40, 0), 1)
    }
}

/// A sound file played as if spoken: 20 ms at a time, the rest at once when stopped.
private final class FilePlayer: @unchecked Sendable {
    let rate: Double
    private let samples: [Float]
    private let queue = DispatchQueue(label: "orzen.voice.file")
    private var timer: DispatchSourceTimer?
    private var offset = 0

    init?(url: URL) {
        guard let file = try? AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)),
              (try? file.read(into: buffer)) != nil, let channel = buffer.floatChannelData?[0] else { return nil }
        rate = file.processingFormat.sampleRate
        samples = Array(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
    }

    func play(samples push: @escaping VoiceRecorder.Samples, level: @escaping VoiceRecorder.Level) {
        let step = Int(rate / 50)
        offset = 0
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(20))
        timer.setEventHandler { [weak self] in
            guard let self, self.offset < self.samples.count else { return }
            let count = min(step, self.samples.count - self.offset)
            self.samples.withUnsafeBufferPointer { all in
                let start = all.baseAddress! + self.offset
                push(start, count)
                level(VoiceRecorder.level(start, count))
            }
            self.offset += count
        }
        self.timer = timer
        self.pushRest = push
        timer.resume()
    }

    private var pushRest: VoiceRecorder.Samples?

    func stop() {
        queue.sync {
            timer?.cancel()
            timer = nil
            guard let push = pushRest, offset < samples.count else { return }
            samples.withUnsafeBufferPointer { all in push(all.baseAddress! + offset, samples.count - offset) }
            offset = samples.count
        }
    }
}
