import AVFoundation
import AVKit
import MediaPlayer
import OrZenKit

@MainActor
final class MediaPlayback {
    static let shared = MediaPlayback()
    static let rates: [Float] = [1, 1.25, 1.5, 2]

    let player = AVPlayer()
    let layer: AVPlayerLayer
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

    var isInPicture: Bool { picture?.isPictureInPictureActive == true }

    func startPicture() {
        if picture == nil { picture = AVPictureInPictureController(playerLayer: layer) }
        picture?.startPictureInPicture()
    }

    func play(key: String, name: String, asset: AVURLAsset) {
        if self.key != key { load(key: key, name: name, asset: asset) }
        activateSession()
        if duration > 0, currentTime >= duration - 0.05 { player.seek(to: .zero) }
        player.playImmediately(atRate: rate)
        setUpCommands()
        changed()
    }

    private func load(key: String, name: String, asset: AVURLAsset) {
        self.key = key
        self.name = name
        failed = false
        let item = AVPlayerItem(asset: asset)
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

    func resume() {
        guard !isPlaying else { return }
        if duration > 0, currentTime >= duration - 0.05 { player.seek(to: .zero) }
        player.playImmediately(atRate: rate)
        changed()
    }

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

    private func activateSession() {
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        try? AVAudioSession.sharedInstance().setActive(true)
        #endif
    }

    private func setUpCommands() {
        guard !commandsReady else { return }
        commandsReady = true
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

extension MediaPlayback {
    static func rateText(_ rate: Float) -> String { rate == 1 ? "1×" : "\(String(format: "%g", rate))×" }

    var progressText: String { "\(TimeText.clock(seconds: currentTime)) / \(TimeText.clock(seconds: duration))" }

    var fraction: Double { duration > 0 ? currentTime / duration : 0 }

    func seek(fraction: Double, exact: Bool) { seek(to: fraction * duration, exact: exact) }

    func play(_ item: MediaItem, context: MediaContext, asset: AVURLAsset? = nil) async throws {
        let asset = if let asset { asset } else { try await context.playable(item) }
        play(key: item.id, name: item.name, asset: asset)
    }

    func toggle(_ item: MediaItem, context: MediaContext) {
        if key == item.id { return toggle() }
        Task { try? await play(item, context: context) }
    }

    static func length(of item: MediaItem, context: MediaContext) async -> Double? {
        if let known = ImageStore.shared.note(item.posterKey) { return known }
        guard let asset = try? await context.playable(item), let seconds = try? await asset.load(.duration).seconds,
              seconds.isFinite, seconds > 0 else { return nil }
        ImageStore.shared.setNote(seconds, for: item.posterKey)
        return seconds
    }
}
