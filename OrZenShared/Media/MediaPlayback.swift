import AVFoundation
import AVKit
import MediaPlayer
import OrZenKit

/// The one thing playing in the app: one player and one layer to show it, so a video carries on
/// when it goes from its row to the viewer, and starting another stops the last. What shows it
/// listens, and asks about its own key.
@MainActor
final class MediaPlayback {
    static let shared = MediaPlayback()
    static let rates: [Float] = [1, 1.25, 1.5, 2]

    let player = AVPlayer()
    let layer: AVPlayerLayer
    /// What shows the layer now: a row's stage gives way to the viewer's, and takes it back after.
    weak var shownBy: AnyObject?
    private(set) var key: String?
    private(set) var name = ""
    private(set) var rate: Float = 1
    private(set) var failed = false
    /// Who shows something of it, held weakly: a row or page that goes away drops out by itself.
    private var listeners: [ObjectIdentifier: Listener] = [:]
    private var ticking: Any?
    private var finished: NSObjectProtocol?
    private var watching: [NSKeyValueObservation] = []
    private var commandsReady = false
    private var picture: AVPictureInPictureController?

    private init() {
        layer = AVPlayerLayer(player: player)
        layer.videoGravity = .resizeAspect
        ticking = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.1, preferredTimescale: 600), queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.changed() }
        }
        watching.append(player.observe(\.timeControlStatus) { [weak self] _, _ in
            Task { @MainActor in self?.changed() }
        })
    }

    var isPlaying: Bool { player.timeControlStatus != .paused }
    var currentTime: Double { player.currentTime().seconds.isFinite ? player.currentTime().seconds : 0 }
    var duration: Double {
        guard let seconds = player.currentItem?.duration.seconds, seconds.isFinite else { return 0 }
        return seconds
    }

    func listen(_ object: AnyObject, _ change: @escaping () -> Void) {
        listeners[ObjectIdentifier(object)] = Listener(object: object, change: change)
    }

    private func changed() {
        listeners = listeners.filter { $0.value.object != nil }
        for listener in listeners.values { listener.change() }
        updateNowPlaying()
    }

    private struct Listener {
        weak var object: AnyObject?
        let change: () -> Void
    }

    /// Floating over everything, it goes on when what opened it closes.
    var isInPicture: Bool { picture?.isPictureInPictureActive == true }

    func startPicture() {
        if picture == nil { picture = AVPictureInPictureController(playerLayer: layer) }
        picture?.startPictureInPicture()
    }

    /// Starts it from where it was, or from its start when something else was playing.
    func play(key: String, name: String, url: URL) {
        if self.key != key { load(key: key, name: name, url: url) }
        activateSession()
        if duration > 0, currentTime >= duration - 0.05 { player.seek(to: .zero) }
        player.playImmediately(atRate: rate)
        setUpCommands()
        changed()
    }

    private func load(key: String, name: String, url: URL) {
        self.key = key
        self.name = name
        failed = false
        let item = AVPlayerItem(url: url)
        watching = Array(watching.prefix(1))
        watching.append(item.observe(\.status) { [weak self] item, _ in
            let failed = item.status == .failed
            Task { @MainActor in
                self?.failed = failed
                self?.changed()
            }
        })
        if let finished { NotificationCenter.default.removeObserver(finished) }
        finished = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.player.pause()
                self?.player.seek(to: .zero)
                self?.changed()
            }
        }
        player.replaceCurrentItem(with: item)
    }

    func pause() {
        player.pause()
        changed()
    }

    func toggle() {
        if isPlaying { pause() } else { resume() }
    }

    /// Goes on from where it is, or from the start when it had played to the end.
    func resume() {
        guard !isPlaying else { return }
        if duration > 0, currentTime >= duration - 0.05 { player.seek(to: .zero) }
        player.playImmediately(atRate: rate)
        changed()
    }

    /// Goes to a place, in seconds; held to a frame near it while dragging, exact when let go.
    func seek(to seconds: Double, exact: Bool = true) {
        let tolerance = exact ? CMTime.zero : CMTime(seconds: 0.25, preferredTimescale: 600)
        player.seek(to: CMTime(seconds: max(0, seconds), preferredTimescale: 600), toleranceBefore: tolerance, toleranceAfter: tolerance)
        changed()
    }

    func skip(_ seconds: Double) { seek(to: min(duration, currentTime + seconds)) }

    func nextRate() {
        let index = Self.rates.firstIndex(of: rate) ?? 0
        rate = Self.rates[(index + 1) % Self.rates.count]
        if isPlaying { player.rate = rate }
        changed()
    }

    /// Nothing is playing or ready any more.
    func stop() {
        player.pause()
        player.replaceCurrentItem(with: nil)
        key = nil
        changed()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    // MARK: Lock screen

    private func activateSession() {
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        try? AVAudioSession.sharedInstance().setActive(true)
        #endif
    }

    private func setUpCommands() {
        guard !commandsReady else { return }
        commandsReady = true
        // The command center does not say which thread it calls on: each goes to the main one.
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.addTarget { [weak self] _ in
            Self.onMain { self?.resume() }
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            Self.onMain { self?.pause() }
            return .success
        }
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            let time = event.positionTime
            Self.onMain { self?.seek(to: time) }
            return .success
        }
    }

    /// At once when called there, else on its next turn.
    private nonisolated static func onMain(_ work: @escaping @MainActor @Sendable () -> Void) {
        if Thread.isMainThread { MainActor.assumeIsolated(work) } else { DispatchQueue.main.async(execute: work) }
    }

    private func updateNowPlaying() {
        guard key != nil else { return }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: name, MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime, MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? Double(rate) : 0
        ]
    }
}

/// What the rows and pages that play a conversation's sound and video share: the line to move
/// along, the time and speed as they read, starting a piece read from its machine.
extension MediaPlayback {
    /// How fast it plays, as its button says it: 1×, 1.25×.
    static func rateText(_ rate: Float) -> String { rate == 1 ? "1×" : "\(String(format: "%g", rate))×" }

    /// Where it is and how long it runs: 0:42 / 3:05.
    var progressText: String { "\(TimeText.clock(seconds: currentTime)) / \(TimeText.clock(seconds: duration))" }

    /// How far along, for the line to move along.
    var fraction: Double { duration > 0 ? currentTime / duration : 0 }

    /// The line moved along: held near a frame while dragging, exact when let go.
    func seek(fraction: Double, exact: Bool) { seek(to: fraction * duration, exact: exact) }

    /// Plays a piece of a conversation, from where it was if it is the one playing: `file` where it
    /// already is on this device, else what the player reads from its machine.
    func play(_ item: MediaItem, context: MediaContext, file: URL? = nil) async throws {
        let url = if let file { file } else { try await context.playable(item) }
        play(key: item.id, name: item.name, url: url)
    }

    /// A sound's button: it pauses or goes on while it is the one playing, else it starts.
    func toggle(_ item: MediaItem, context: MediaContext) {
        if key == item.id { return toggle() }
        Task { try? await play(item, context: context) }
    }

    /// How long a sound runs, read once from the head of its file and kept with it.
    static func length(of item: MediaItem, context: MediaContext) async -> Double? {
        if let known = ImageStore.shared.note(item.posterKey) { return known }
        guard let url = try? await context.playable(item), let seconds = try? await AVURLAsset(url: url).load(.duration).seconds,
              seconds.isFinite, seconds > 0 else { return nil }
        ImageStore.shared.setNote(seconds, for: item.posterKey)
        return seconds
    }
}
