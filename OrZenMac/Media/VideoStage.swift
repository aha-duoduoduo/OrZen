import AVKit
import AppKit
import OrZenKit

/// A button that plays and pauses.
final class PlayButton: PressView {
    var isPlaying = false { didSet { if isPlaying != oldValue { needsDisplay = true } } }
    var tint: NSColor = Theme.t1

    override func draw(_ dirtyRect: NSRect) {
        if hovering {
            Theme.sel.setFill()
            NSBezierPath(ovalIn: bounds).fill()
        }
        if let image = Symbol.image(isPlaying ? "pause.fill" : "play.fill", size: 13, color: tint) {
            Symbol.draw(image, centeredIn: bounds.offsetBy(dx: isPlaying ? 0 : 1, dy: 0))
        }
    }
    override func accessibilityLabel() -> String? { isPlaying ? String(localized: "暂停") : String(localized: "播放") }
}

/// How fast it plays, which a click steps through.
final class RateButton: PressView {
    var rate: Float = 1 { didSet { if rate != oldValue { needsDisplay = true } } }
    var tint: NSColor = Theme.t3

    override func draw(_ dirtyRect: NSRect) {
        LineText.draw(text(hovering ? Theme.t1 : tint), in: CGRect(x: 0, y: (bounds.height - 16) / 2, width: bounds.width, height: 16))
    }

    /// Room for its speed: 1× in the room it always had, 1.25× not cut short.
    var fittingWidth: CGFloat { max(30, ceil(LineText.width(text(tint)))) }

    private func text(_ color: NSColor) -> NSAttributedString {
        LineText.string(MediaPlayback.rateText(rate), font: .monospacedDigitSystemFont(ofSize: Theme.mediaSize, weight: .medium), color: color)
    }
    override func accessibilityLabel() -> String? { String(localized: "播放速度") }
}

/// A thin line to move along what plays: the part played brighter, a knob under the pointer.
final class MediaScrubber: HoverView {
    var fraction: Double = 0 { didSet { if fraction != oldValue { needsDisplay = true } } }
    var onChange: ((Double, Bool) -> Void)?
    private(set) var isDragging = false
    var track: NSColor = Theme.pickedEdge
    var fill: NSColor = Theme.t2

    override func draw(_ dirtyRect: NSRect) {
        let height: CGFloat = hovering || isDragging ? 4 : 3
        let bar = CGRect(x: 0, y: (bounds.height - height) / 2, width: bounds.width, height: height)
        track.setFill()
        NSBezierPath(roundedRect: bar, xRadius: height / 2, yRadius: height / 2).fill()
        let done = CGRect(x: 0, y: bar.minY, width: max(height, bar.width * fraction), height: height)
        fill.setFill()
        NSBezierPath(roundedRect: done, xRadius: height / 2, yRadius: height / 2).fill()
        if hovering || isDragging {
            NSBezierPath(ovalIn: CGRect(x: min(bar.width - 10, max(0, done.width - 5)), y: bounds.midY - 5, width: 10, height: 10)).fill()
        }
    }

    private func follow(_ event: NSEvent, done: Bool) {
        let x = convert(event.locationInWindow, from: nil).x
        fraction = min(1, max(0, x / max(1, bounds.width)))
        onChange?(fraction, done)
    }
    override func mouseDown(with event: NSEvent) {
        isDragging = true
        follow(event, done: false)
    }
    override func mouseDragged(with event: NSEvent) { follow(event, done: false) }
    override func mouseUp(with event: NSEvent) {
        isDragging = false
        follow(event, done: true)
        needsDisplay = true
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .slider }
    override func accessibilityValue() -> Any? { fraction }
}

/// A video and what controls it, on a row, in the viewer or on a card: the one player of the app
/// shows here while this is what plays. The controls are a capsule of glass over the foot, gone
/// while it plays and the pointer rests.
final class VideoStage: NSView {
    var onExpand: (() -> Void)? { didSet { expand.isHidden = onExpand == nil; needsLayout = true } }
    let item: MediaItem
    private let context: MediaContext
    private let poster = NSImageView()
    private let video = NSView()
    private let glass = NSGlassEffectView()
    private let bar = FlippedView()
    private let button = PlayButton()
    private let scrubber = MediaScrubber()
    private let time = NSTextField(labelWithString: "")
    private let speed = RateButton()
    private let picture = BarButton(symbol: "pip.enter", label: String(localized: "画中画"), help: String(localized: "画中画"), symbolSize: 13)
    private let expand = BarButton(symbol: "arrow.up.left.and.arrow.down.right", label: String(localized: "放大查看"), help: String(localized: "放大查看"), symbolSize: 12)
    private let note = NSTextField(labelWithString: "")
    private var hideTimer: Timer?
    private var controlsShown = true
    private let given: URL?

    /// `file`: where it already is on this Mac, for a card.
    init(item: MediaItem, context: MediaContext, corner: CGFloat = 0, poster image: NSImage? = nil, file: URL? = nil) {
        self.item = item
        self.context = context
        given = file
        super.init(frame: .zero)
        // Over a picture, whatever the app's appearance.
        appearance = NSAppearance(named: .darkAqua)
        wantsLayer = true
        layer?.cornerRadius = corner
        layer?.cornerCurve = .continuous
        layer?.masksToBounds = corner > 0
        layer?.backgroundColor = NSColor.black.cgColor
        poster.image = image ?? ImageStore.shared.image(item.posterKey)
        poster.imageScaling = .scaleProportionallyUpOrDown
        addSubview(poster)
        video.wantsLayer = true
        addSubview(video)
        note.font = Theme.meta()
        note.textColor = .white
        note.alignment = .center
        note.isHidden = true
        addSubview(note)
        // Darker than glass alone, as what floats over the conversation: a bright frame shows
        // through it otherwise, under white marks.
        MediaInk.darkGlass(glass, holding: bar, shade: 0.5)
        scrubber.track = MediaInk.track
        scrubber.fill = MediaInk.played
        addSubview(glass)
        for view in [button, scrubber, time, speed, picture, expand] as [NSView] { bar.addSubview(view) }
        expand.isHidden = true
        picture.isHidden = !AVPictureInPictureController.isPictureInPictureSupported()
        button.action = { [weak self] in self?.toggle() }
        scrubber.onChange = { [weak self] fraction, done in
            guard let self, self.isShowingPlayback else { return }
            MediaPlayback.shared.seek(fraction: fraction, exact: done)
        }
        speed.action = { MediaPlayback.shared.nextRate() }
        picture.action = { [weak self] in self?.startPicture() }
        expand.action = { [weak self] in self?.onExpand?() }
        time.font = .monospacedDigitSystemFont(ofSize: Theme.mediaSize, weight: .regular)
        time.textColor = MediaInk.time
        MediaPlayback.shared.listen(self) { [weak self] in self?.update() }
        update()
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }

    func posterArrived() { if poster.image == nil { poster.image = ImageStore.shared.image(item.posterKey) } }

    /// The app's player plays this, not something else.
    var isShowingPlayback: Bool { MediaPlayback.shared.key == item.id }

    func play() {
        if isShowingPlayback { return take(playing: true) }
        Task { [weak self] in
            guard let self else { return }
            do {
                try await MediaPlayback.shared.play(self.item, context: self.context, file: self.given)
                self.take(playing: true)
            } catch {
                self.note.stringValue = String(localized: "无法播放：\(error.localizedDescription)")
                self.note.isHidden = false
                self.needsLayout = true
            }
        }
    }

    /// Shows the player here, as it goes on from wherever it played.
    func take(playing: Bool = false) {
        guard isShowingPlayback, !MediaPlayback.shared.isInPicture else { return }
        let shared = MediaPlayback.shared.layer
        MediaPlayback.shared.shownBy = self
        if shared.superlayer !== video.layer {
            shared.removeFromSuperlayer()
            video.layer?.addSublayer(shared)
        }
        placeLayer()
        if playing, !MediaPlayback.shared.isPlaying { MediaPlayback.shared.toggle() }
        update()
    }

    func toggle() {
        guard isShowingPlayback else { return play() }
        take()
        MediaPlayback.shared.toggle()
        showControls()
    }

    private func startPicture() {
        guard isShowingPlayback else { return }
        take()
        MediaPlayback.shared.startPicture()
    }

    private func update() {
        let playback = MediaPlayback.shared
        guard isShowingPlayback else {
            button.isPlaying = false
            scrubber.fraction = 0
            let known = ImageStore.shared.note(item.posterKey)
            setTime(known.map { TimeText.clock(seconds: $0) } ?? "")
            return
        }
        if playback.shownBy == nil, !playback.isInPicture { take() }
        button.isPlaying = playback.isPlaying
        if speed.rate != playback.rate {
            speed.rate = playback.rate
            needsLayout = true
        }
        note.isHidden = !playback.failed
        if playback.failed { note.stringValue = String(localized: "无法播放") }
        if !scrubber.isDragging { scrubber.fraction = playback.fraction }
        setTime(playback.progressText)
        video.isHidden = false
        if playback.isPlaying { scheduleHide() } else { showControls(keep: true) }
    }

    /// Laid out again only for a text of another length: it changes ten times a second.
    private func setTime(_ text: String) {
        guard text != time.stringValue else { return }
        let resized = text.count != time.stringValue.count
        time.stringValue = text
        if resized { needsLayout = true }
    }

    // MARK: Controls

    func showControls(keep: Bool = false) {
        hideTimer?.invalidate()
        if !controlsShown {
            controlsShown = true
            NSAnimationContext.runAnimationGroup { $0.duration = 0.15; glass.animator().alphaValue = 1 }
        }
        if !keep { scheduleHide() }
    }

    private func scheduleHide() {
        guard hideTimer?.isValid != true else { return }
        hideTimer = Timer.scheduledTimer(withTimeInterval: 2.2, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, MediaPlayback.shared.isPlaying, self.isShowingPlayback, !self.scrubber.isDragging else { return }
                self.controlsShown = false
                NSAnimationContext.runAnimationGroup { $0.duration = 0.25; self.glass.animator().alphaValue = 0 }
            }
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
    }
    override func mouseMoved(with event: NSEvent) { showControls() }
    override func mouseEntered(with event: NSEvent) { showControls() }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2, let onExpand { return onExpand() }
        if event.clickCount == 1 { toggle() }
    }

    // MARK: Layout

    private func placeLayer() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if MediaPlayback.shared.layer.superlayer === video.layer { MediaPlayback.shared.layer.frame = video.bounds }
        CATransaction.commit()
    }

    override func layout() {
        super.layout()
        poster.frame = bounds
        video.frame = bounds
        placeLayer()
        note.frame = CGRect(x: 16, y: bounds.midY - 10, width: bounds.width - 32, height: 20)
        let width = min(560, bounds.width - 16)
        glass.frame = CGRect(x: bounds.midX - width / 2, y: bounds.height - 40 - 8, width: width, height: 40)
        bar.frame = CGRect(origin: .zero, size: glass.frame.size)
        button.frame = CGRect(x: 6, y: 5, width: 30, height: 30)
        // On a narrow video what can wait goes: the line to move along stays.
        let narrow = width < 340
        time.isHidden = narrow
        speed.isHidden = narrow
        picture.isHidden = narrow || !AVPictureInPictureController.isPictureInPictureSupported()
        var right = width - 8
        for view in [expand, picture] as [NSView] where !view.isHidden {
            right -= 30
            view.frame = CGRect(x: right, y: 4, width: 30, height: 32)
        }
        if !narrow {
            speed.frame = CGRect(x: right - 2 - speed.fittingWidth, y: 5, width: speed.fittingWidth, height: 30)
            right = speed.frame.minX - 6
            let timeWidth = ceil(time.intrinsicContentSize.width) + 2
            time.frame = CGRect(x: right - timeWidth, y: 12, width: timeWidth, height: 18)
            right = time.frame.minX
        }
        scrubber.frame = CGRect(x: 42, y: 13, width: max(0, right - 42 - 10), height: 14)
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        if newWindow == nil { hideTimer?.invalidate() }
    }
}
