import Foundation

/// What a recognition says: the words so far (the whole utterance, in place of the last), the
/// final words, or why it failed.
enum VoiceEvent: Sendable {
    case partial(String)
    case final(String)
    case failure(String)

    typealias Handler = @MainActor @Sendable (VoiceEvent) -> Void
}

/// What the microphone's samples go into, from the capture's queue.
protocol VoiceRecognition: AnyObject, Sendable {
    /// Mono float samples at the microphone's rate.
    func push(_ samples: UnsafePointer<Float>, count: Int)
    /// Done speaking: the final words follow.
    func finish()
    /// Not what was meant: nothing more is wanted from it.
    func cancel()
}

extension VoiceRecognition {
    func cancel() { finish() }
}

/// Made for a hold on the main thread; given the microphone's sample rate on the capture's queue,
/// it is the recognition the samples go into, or nil when it cannot take them.
typealias VoiceRecognizer = @Sendable (Double) -> (any VoiceRecognition)?

/// Where a hold is recognized: by a plugin on a machine's Host, chosen in the settings
/// (`HostVoice`); or, in a build with a recognition of its own (`ORZEN_DEVICE_VOICE`), by that,
/// from this device.
@MainActor
enum VoiceRecognizers {
    /// Gets ready as a press begins, ahead of the words.
    static func prewarm(app: AppModel?) {
        #if ORZEN_DEVICE_VOICE
        DeviceVoice.prewarm()
        #else
        HostVoice.prewarm(app: app)
        #endif
    }

    /// The recognition for a hold beginning, or why there is none, in words for the person holding.
    static func open(app: AppModel?, onEvent: @escaping VoiceEvent.Handler) -> Result<VoiceRecognizer, VoiceUnavailable> {
        #if ORZEN_DEVICE_VOICE
        .success(DeviceVoice.recognizer(onEvent: onEvent))
        #else
        HostVoice.open(app: app, onEvent: onEvent)
        #endif
    }
}

struct VoiceUnavailable: Error {
    var reason: String
}
