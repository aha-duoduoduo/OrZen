import Foundation
import OrZenVoiceCore
#if os(iOS)
import UIKit
#endif

/// Made for a hold on the main thread; given the microphone's sample rate on the capture queue,
/// returns the active recognition session or nil when it cannot start.
typealias VoiceRecognizer = @Sendable (Double) -> (any VoiceRecognition)?

/// Routes a voice hold to this device's chosen recognition source: built-in OS on-device speech
/// (default), OpenAI-compatible format, or a user-imported custom recognition service.
@MainActor
enum VoiceRecognizers {
    private static var lifecycleHooked = false
    private static var builtInLaunchPrepared = false

    private static func installLifecycleHooksIfNeeded() {
        guard !lifecycleHooked else { return }
        lifecycleHooked = true
        #if os(iOS)
        NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { _ in
            // Release immediately when idle; if finishing an utterance, let it finish under the
            // iOS background task and tear down as soon as it settles.
            VoiceCustomRuntime.shared.teardownWhenIdle()
        }
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { _ in
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "系统内存不足，识别已中断"))
        }
        #endif
    }

    /// Quietly prepares the system on-device speech model once after the first composer appears,
    /// so the user's first built-in hold rarely has to wait for a model download.
    static func prepareBuiltInOnLaunchIfNeeded() {
        guard !builtInLaunchPrepared else { return }
        #if ORZEN_TEST_HOOKS
        if ScriptedWords.given != nil || ScriptedWords.forcedFailure != nil { return }
        #endif
        guard VoicePreferences.mode == .builtIn else { return }
        builtInLaunchPrepared = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
            MainActor.assumeIsolated {
                guard VoicePreferences.mode == .builtIn else { return }
                AppleOnDeviceSpeech.prewarm()
            }
        }
    }

    /// Gets ready as a press begins, ahead of the first spoken words.
    static func prewarm() {
        #if ORZEN_TEST_HOOKS
        if ScriptedWords.given != nil || ScriptedWords.forcedFailure != nil { return }
        #endif
        installLifecycleHooksIfNeeded()
        switch VoicePreferences.mode {
        case .builtIn:
            AppleOnDeviceSpeech.prewarm()
        case .openAI:
            break
        case .custom:
            guard let record = VoicePreferences.custom.selected(),
                  let source = VoicePreferences.custom.source(for: record.id) else { return }
            let modelsDir = VoicePreferences.custom.modelsDir(for: record.id)
            if !record.manifest.models.isEmpty {
                guard !VoiceModelDownloader.isActive(modelsDir: modelsDir) else { return }
                let state = VoiceModelDownloader.inspectState(manifest: record.manifest, modelsDir: modelsDir)
                guard state.isReady else { return }
            }
            let config = VoicePreferences.custom.resolvedConfig(for: record)
            for field in record.manifest.fields where field.required {
                if (config[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return }
            }
            VoiceCustomRuntime.shared.prewarm(
                source: source,
                config: config,
                storage: VoicePreferences.custom.stateStore(for: record.id),
                modelsDir: modelsDir
            )
        }
    }

    /// Opens the recognition for a hold beginning, or fails fast with a user-facing reason.
    static func open(onEvent: @escaping VoiceEvent.Handler) -> Result<VoiceRecognizer, VoiceUnavailable> {
        #if ORZEN_TEST_HOOKS
        if let reason = ScriptedWords.forcedFailure {
            return .failure(VoiceUnavailable(reason: reason))
        }
        if let words = ScriptedWords.given {
            return .success { _ in ScriptedWords(words, onEvent: onEvent) }
        }
        #endif
        installLifecycleHooksIfNeeded()
        switch VoicePreferences.mode {
        case .builtIn:
            return .success { rate in
                AppleSpeechSession(sampleRate: rate, onEvent: onEvent)
            }
        case .openAI:
            let config = VoicePreferences.openAIConfig
            guard config.transcriptionURL() != nil else {
                return .failure(VoiceUnavailable(reason: String(localized: "接口地址格式不正确")))
            }
            if config.usesDefaultHost, config.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return .failure(VoiceUnavailable(reason: String(localized: "请先在设置里填写密钥")))
            }
            return .success { rate in
                do {
                    return try OpenAISpeechSession(sampleRate: rate, config: config, onEvent: onEvent)
                } catch {
                    let message = (error as? VoiceServiceError)?.message ?? error.localizedDescription
                    DispatchQueue.main.async { MainActor.assumeIsolated { onEvent(.failure(message)) } }
                    return nil
                }
            }
        case .custom:
            if VoicePreferences.custom.isUnreadable {
                return .failure(VoiceUnavailable(reason: String(localized: "识别服务列表无法读取")))
            }
            guard let record = VoicePreferences.custom.selected(),
                  let source = VoicePreferences.custom.source(for: record.id) else {
                return .failure(VoiceUnavailable(reason: String(localized: "请先在设置里导入自定义识别服务")))
            }
            let modelsDir = VoicePreferences.custom.modelsDir(for: record.id)
            if !record.manifest.models.isEmpty {
                if VoiceModelDownloader.isActive(modelsDir: modelsDir) {
                    return .failure(VoiceUnavailable(reason: String(localized: "离线模型正在准备中，请稍候")))
                }
                let modelState = VoiceModelManager.shared.state(for: record)
                if !modelState.isReady {
                    let msg: String
                    if modelState.isActive {
                        msg = String(localized: "离线模型正在准备中，请稍候")
                    } else {
                        msg = String(localized: "请先在设置里下载离线模型")
                    }
                    return .failure(VoiceUnavailable(reason: msg))
                }
            }
            let config = VoicePreferences.custom.resolvedConfig(for: record)
            for field in record.manifest.fields where field.required {
                if (config[field.key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return .failure(VoiceUnavailable(reason: String(localized: "请先在设置里填写“\(field.label)”")))
                }
            }
            let store = VoicePreferences.custom.stateStore(for: record.id)
            let manifest = record.manifest
            return .success { rate in
                do {
                    return try VoiceCustomRuntime.shared.openSession(
                        sampleRate: rate,
                        manifest: manifest,
                        source: source,
                        config: config,
                        storage: store,
                        modelsDir: modelsDir,
                        onEvent: onEvent
                    )
                } catch {
                    let message = (error as? VoiceServiceError)?.message ?? error.localizedDescription
                    DispatchQueue.main.async { MainActor.assumeIsolated { onEvent(.failure(message)) } }
                    return nil
                }
            }
        }
    }
}

struct VoiceUnavailable: Error {
    var reason: String
}

#if ORZEN_TEST_HOOKS
/// Deterministic stand-in for UI tests (`-OrZenVoiceWords <text>`), so UI tests verify hold, rise,
/// cancel and settings without contacting external services or needing simulator speech assets.
final class ScriptedWords: VoiceRecognition, @unchecked Sendable {
    static var given: String? { UserDefaults.standard.string(forKey: "OrZenVoiceWords") }
    static var forcedFailure: String? { UserDefaults.standard.string(forKey: "OrZenVoiceFail") }

    private let words: [Character]
    private let handler: VoiceEvent.Handler
    private let queue = DispatchQueue(label: "orzen.voice.words")
    private var timer: DispatchSourceTimer?
    private var shown = 0
    private var cancelled = false

    init(_ text: String, onEvent: @escaping VoiceEvent.Handler) {
        words = Array(text)
        handler = onEvent
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 0.4, repeating: 0.12)
        timer.setEventHandler { [weak self] in
            guard let self, !self.cancelled, self.shown < self.words.count else { return }
            self.shown += 1
            self.send(.partial(String(self.words[..<self.shown])))
        }
        self.timer = timer
        timer.resume()
    }

    func push(_ samples: UnsafePointer<Float>, count: Int) {}

    func finish() {
        queue.async {
            guard !self.cancelled, let timer = self.timer else { return }
            timer.cancel()
            self.timer = nil
            self.queue.asyncAfter(deadline: .now() + 0.3) {
                guard !self.cancelled else { return }
                self.send(.final(String(self.words)))
            }
        }
    }

    func cancel() {
        queue.async {
            self.cancelled = true
            self.timer?.cancel()
            self.timer = nil
        }
    }

    private func send(_ event: VoiceEvent) {
        let handler = handler
        DispatchQueue.main.async { MainActor.assumeIsolated { handler(event) } }
    }
}
#endif
