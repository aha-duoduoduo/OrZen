import AVFoundation
import Foundation
import OrZenVoiceCore
#if os(iOS)
import UIKit
#endif

/// One hold of the composer: the microphone into the recognition (`VoiceRecognizers`), the words
/// so far and then the final words told as they come, and how loud it is for the wave.
@MainActor
final class VoiceDictation {
    enum Phase { case idle, listening, finishing }

    private(set) var phase = Phase.idle
    /// This hold reached the recording's length limit: its words are short of what was said.
    private(set) var cut = false
    /// The words so far, or the final words with `true`.
    var onWords: ((String, Bool) -> Void)?
    /// 0 to 1, many times a second while listening.
    var onLevel: ((Float) -> Void)?
    var onPhase: ((Phase) -> Void)?
    /// Non-error status while waiting (e.g. downloading the on-device speech model), nil to clear.
    var onStatus: ((String?) -> Void)?
    /// Why it could not listen or recognize, in words for the person holding.
    var onFailure: ((String) -> Void)?

    /// The microphone and the recognition, started and stopped off the main thread: the composer
    /// moves as it starts, and a microphone can take a moment to open.
    private let capture = Capture()
    /// Each hold's own: events from an earlier one, still coming, are dropped.
    private var hold = 0
    #if os(iOS)
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    nonisolated(unsafe) private var observers: [NSObjectProtocol] = []
    #endif

    init() {
        VoiceRecognizers.prepareBuiltInOnLaunchIfNeeded()
        #if os(iOS)
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                // Locking the screen or switching apps mid-hold finishes what was already spoken
                // instead of dropping it, protected by a short iOS background execution task.
                if self?.phase == .listening { self?.end() }
            }
        })
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            let began = raw == AVAudioSession.InterruptionType.began.rawValue
            MainActor.assumeIsolated {
                if began, self?.phase == .listening { self?.end() }
            }
        })
        #endif
    }

    deinit {
        capture.stop(cancelled: true)
        #if os(iOS)
        for token in observers { NotificationCenter.default.removeObserver(token) }
        #endif
    }

    /// Gets ready as a press begins, ahead of the words.
    func prewarm() { VoiceRecognizers.prewarm() }

    /// Starts listening; false when it cannot: the microphone is not allowed (asked the first
    /// time; the hold then ends with the system's question). A microphone that will not open
    /// ends it a moment later, with the reason.
    @discardableResult
    func begin() -> Bool {
        guard phase == .idle else { return false }
        switch VoiceRecorder.permission {
        case .granted: break
        case .undetermined:
            Task { _ = await VoiceRecorder.requestPermission() }
            return false
        default:
            #if os(macOS)
            onFailure?(String(localized: "没有麦克风权限，在“系统设置 › 隐私与安全性 › 麦克风”里允许 OrZen"))
            #else
            onFailure?(String(localized: "没有麦克风权限，在“设置 › OrZen”里允许使用麦克风"))
            #endif
            return false
        }
        hold += 1
        cut = false
        let current = hold
        let recognizer: VoiceRecognizer
        switch VoiceRecognizers.open(onEvent: { [weak self] event in self?.take(event, hold: current) }) {
        case .success(let made): recognizer = made
        case .failure(let unavailable):
            onFailure?(unavailable.reason)
            return false
        }
        // Ended as it opened, and said so: what the press started was over before the hold (the
        // Host has no plugin). No microphone for it.
        guard hold == current else { return false }
        // The level comes many times a second; the main thread takes the latest.
        let level = LevelRelay { [weak self] value in
            guard let self, self.hold == current, self.phase == .listening else { return }
            self.onLevel?(value)
        }
        capture.start(level: level, recognizer: recognizer, failed: { [weak self] reason in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.fail(reason, hold: current) } }
        })
        set(.listening)
        return true
    }

    /// Done speaking: the final words follow.
    func end() {
        guard phase == .listening else { return }
        #if os(iOS)
        beginBackgroundTaskIfNeeded(for: hold)
        #endif
        capture.stop()
        set(.finishing)
    }

    /// Not what was meant: the microphone closes, and the words of this hold, still coming, are
    /// dropped.
    func cancel() {
        guard phase != .idle else { return }
        close()
    }

    private func take(_ event: VoiceEvent, hold: Int) {
        guard hold == self.hold else { return }
        switch event {
        case .status(let text):
            onStatus?(text)
        case .partial(let words):
            onStatus?(nil)
            onWords?(words, false)
        case .final(let words):
            close()
            onWords?(words, true)
        case .failure(let reason):
            fail(String(localized: "没有识别出来：\(reason)"), hold: hold)
        case .full:
            cut = true
            end()
            onFailure?(String(localized: "已录满五分钟，之后的话没有录入"))
        }
    }

    private func fail(_ reason: String, hold: Int) {
        guard hold == self.hold else { return }
        close()
        onFailure?(reason)
    }

    /// The hold is over, however it ended (its final words, a failure, called off): the microphone
    /// closes, also when the recognition finished before the hold did, and nothing more of the
    /// hold is taken.
    private func close() {
        hold += 1
        onStatus?(nil)
        capture.stop(cancelled: true)
        #if os(iOS)
        endBackgroundTask()
        #endif
        set(.idle)
    }

    #if os(iOS)
    private func beginBackgroundTaskIfNeeded(for currentHold: Int) {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "OrZenVoiceFinish") { [weak self] in
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let self else { return }
                    VoiceCustomRuntime.shared.teardown(reason: String(localized: "应用切到后台，识别已中断"))
                    self.fail(String(localized: "应用切到后台，识别已中断"), hold: currentHold)
                }
            }
        }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        let id = backgroundTask
        backgroundTask = .invalid
        UIApplication.shared.endBackgroundTask(id)
    }
    #endif

    private func set(_ next: Phase) {
        guard next != phase else { return }
        phase = next
        onPhase?(next)
    }
}

/// The microphone into a recognition session, on a queue of its own: a stop always comes after
/// the start before it.
private final class Capture: @unchecked Sendable {
    private let queue = DispatchQueue(label: "orzen.voice.capture", qos: .userInitiated)
    private var recorder: VoiceRecorder?
    private var session: (any VoiceRecognition)?

    func start(level: LevelRelay, recognizer: @escaping VoiceRecognizer, failed: @escaping @Sendable (String) -> Void) {
        queue.async {
            self.stopNow(cancelled: true)
            let recorder = VoiceRecorder()
            self.recorder = recorder
            do {
                let rate = try recorder.prepare()
                guard rate > 0, let session = recognizer(rate) else {
                    self.stopNow(cancelled: true)
                    return failed(String(localized: "没有可用的麦克风"))
                }
                self.session = session
                try recorder.start(samples: { samples, count in session.push(samples, count: count) }, level: { level.send($0) })
            } catch {
                self.stopNow(cancelled: true)
                failed(String(localized: "麦克风没有打开：\(error.localizedDescription)"))
            }
        }
    }

    /// The microphone closes; the words so far are finished into the final ones, or, called off,
    /// dropped.
    func stop(cancelled: Bool = false) { queue.async { self.stopNow(cancelled: cancelled) } }

    private func stopNow(cancelled: Bool) {
        recorder?.stop()
        recorder = nil
        if cancelled {
            session?.cancel()
            session = nil
        } else {
            // Keep the session retained until close() clears it on final/failure/cancel, so
            // mid-finish cancellation reaches it and nothing drops prematurely.
            session?.finish()
        }
    }
}

/// Levels from the audio thread to the main thread, the newest only, about thirty times a second.
private final class LevelRelay: @unchecked Sendable {
    private let lock = NSLock()
    private var latest: Float = 0
    private var scheduled = false
    private let deliver: @MainActor (Float) -> Void

    init(_ deliver: @escaping @MainActor (Float) -> Void) { self.deliver = deliver }

    func send(_ value: Float) {
        lock.lock()
        latest = value
        let schedule = !scheduled
        scheduled = true
        lock.unlock()
        guard schedule else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0 / 30) {
            MainActor.assumeIsolated {
                self.lock.lock()
                let value = self.latest
                self.scheduled = false
                self.lock.unlock()
                self.deliver(value)
            }
        }
    }
}
