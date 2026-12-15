import AppKit
import OrZenKit
import PDFKit

/// The app's own place to look at what a conversation shows, over the whole window: it opens out of
/// the picture clicked and goes back into it, moves through everything the conversation shows, and
/// its controls go while the pointer rests. It is dark whatever the app's appearance, as pictures
/// are best seen. Its buttons are in `MediaViewerActions.swift`, the arrows and the strip of
/// everything it goes through in `MediaStrip.swift`.
final class MediaViewer: NSView {
    /// Where a piece of media shows in the window now, to open from and close to.
    var sourceFrame: ((MediaItem) -> CGRect?)?
    var onClose: (() -> Void)?
    /// Puts it on a card beside the conversation.
    var onCard: ((MediaItem) -> Void)?

    private(set) var gallery: MediaGallery
    let context: MediaContext
    private(set) var index: Int
    private let backdrop = NSVisualEffectView()
    private let shade = NSView()
    private let track = NSView()
    /// Over the blurred ground and the pages, under the controls: what flies in and out.
    private let flight = FlippedView()
    private var pages: [Int: any MediaPage] = [:]
    private let titleLabel = NSTextField(labelWithString: "")
    private let countLabel = NSTextField(labelWithString: "")
    private let actionsGlass = NSGlassEffectView()
    let actions = FlippedView()
    var buttons: [BarButton] = []
    var copyButton: BarButton?
    var copiedReset: DispatchWorkItem?
    private let previous = RoundArrow(symbol: "chevron.left", label: String(localized: "上一个"))
    private let next = RoundArrow(symbol: "chevron.right", label: String(localized: "下一个"))
    private let strip: ThumbnailStrip
    private var chrome: [NSView] { [titleLabel, countLabel, actionsGlass, previous, next, strip] }
    private var chromeShown = true
    private var hideTimer: Timer?
    private var keys: Any?
    private var swipe: CGFloat = 0
    private var swiping = false
    /// How fast the fingers last moved sideways, in points a second, and when.
    private var swipeSpeed: CGFloat = 0
    private var lastSwipe: TimeInterval = 0
    private var swipeQuiet: DispatchWorkItem?
    private var wheel: CGFloat = 0
    private var lastWheelStep: TimeInterval = 0
    private var closing = false

    init(gallery: MediaGallery, context: MediaContext) {
        self.gallery = gallery
        self.context = context
        index = min(gallery.start, gallery.items.count - 1)
        strip = ThumbnailStrip(items: gallery.items, context: context)
        super.init(frame: .zero)
        appearance = NSAppearance(named: .darkAqua)
        wantsLayer = true
        backdrop.blendingMode = .withinWindow
        backdrop.material = .fullScreenUI
        backdrop.state = .active
        addSubview(backdrop)
        shade.wantsLayer = true
        shade.layer?.backgroundColor = MediaInk.backdrop.cgColor
        addSubview(shade)
        track.wantsLayer = true
        addSubview(track)
        flight.wantsLayer = true
        flight.isHidden = true
        addSubview(flight)
        titleLabel.font = Theme.ui(.medium)
        titleLabel.textColor = MediaInk.words
        titleLabel.lineBreakMode = .byTruncatingMiddle
        countLabel.font = .monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular)
        countLabel.textColor = MediaInk.quiet
        MediaInk.darkGlass(actionsGlass, holding: actions, shade: 0.35)
        for view in chrome { addSubview(view) }
        previous.action = { [weak self] in self?.go(-1) }
        next.action = { [weak self] in self?.go(1) }
        strip.onPick = { [weak self] picked in self?.go(to: picked) }
        makeButtons()
        setAccessibilityRole(.group)
        setAccessibilityLabel(String(localized: "媒体查看器"))
    }
    required init?(coder: NSCoder) { fatalError() }
    override var isFlipped: Bool { true }

    /// The most found while it could not grow yet.
    private var coming: [MediaItem]?

    /// More of what the conversation shows was found: what is shown stays, the rest takes its place
    /// around it. False once the viewer is closing.
    func grow(to items: [MediaItem]) -> Bool {
        guard !closing else { return false }
        let shown = gallery.items[index].id
        guard items.count != gallery.items.count, let at = items.firstIndex(where: { $0.id == shown }) else { return true }
        // Under the fingers, or on its way: once it rests.
        guard !swiping, track.layer?.animationKeys()?.isEmpty != false, !track.isHidden else {
            let waits = coming != nil
            coming = items
            if !waits {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
                    guard let self, let items = coming else { return }
                    coming = nil
                    _ = grow(to: items)
                }
            }
            return true
        }
        var kept: [Int: any MediaPage] = [:]
        for (old, page) in pages {
            if let now = items.firstIndex(where: { $0.id == gallery.items[old].id }), abs(now - at) <= 1 { kept[now] = page } else { page.showing(false); page.removeFromSuperview() }
        }
        pages = kept
        coming = nil
        gallery.items = items
        index = at
        strip.show(items)
        show(animated: false)
        return true
    }

    // MARK: Opening and closing

    func open() {
        watchKeys()
        window?.makeFirstResponder(self)
        layoutSubtreeIfNeeded()
        show(animated: false)
        guard let page = pages[index], let source = sourceFrame?(gallery.items[index]), let picture = thumbnail(of: gallery.items[index]) else {
            alphaValue = 0
            NSAnimationContext.runAnimationGroup { $0.duration = Theme.quickDuration; animator().alphaValue = 1 }
            scheduleHide()
            return
        }
        let flying = flyingLayer(picture, frame: convert(source, from: nil), corner: Theme.codeRadius)
        track.isHidden = true
        setChrome(alpha: 0)
        for view in [backdrop, shade] { view.alphaValue = 0 }
        let target = page.convert(page.fittedFrame, to: self)
        fly(flying, to: target, corner: 0, duration: 0.34) { [weak self] in
            flying.removeFromSuperlayer()
            self?.track.isHidden = false
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.26
            for view in [backdrop, shade] { view.animator().alphaValue = 1 }
            for view in chrome { view.animator().alphaValue = 1 }
        }
        scheduleHide()
    }

    func close() {
        guard !closing else { return }
        closing = true
        if let keys { NSEvent.removeMonitor(keys) }
        keys = nil
        stopSlide()
        hideTimer?.invalidate()
        if let page = pages[index], page is VideoPage, MediaPlayback.shared.isPlaying, !MediaPlayback.shared.isInPicture { MediaPlayback.shared.pause() }
        let item = gallery.items[index]
        let end = { [weak self] in
            self?.removeFromSuperview()
            self?.onClose?()
        }
        guard let page = pages[index], !(page is PDFPage), !page.isZoomed || page is VideoPage, let source = sourceFrame?(item), let picture = thumbnail(of: item) else {
            NSAnimationContext.runAnimationGroup({ $0.duration = Theme.quickDuration; animator().alphaValue = 0 }, completionHandler: { MainActor.assumeIsolated(end) })
            return
        }
        let flying = flyingLayer(picture, frame: page.convert(page.fittedFrame, to: self), corner: 0)
        track.isHidden = true
        fly(flying, to: convert(source, from: nil), corner: Theme.codeRadius, duration: 0.28, done: end)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.22
            for view in [backdrop, shade] { view.animator().alphaValue = 0 }
            for view in chrome { view.animator().alphaValue = 0 }
        }
    }

    private func thumbnail(of item: MediaItem) -> NSImage? {
        if case .picture(let image) = item.origin { return image }
        return ImageStore.shared.image(item.kind == .image ? item.id : item.posterKey)
    }

    private func flyingLayer(_ picture: NSImage, frame: CGRect, corner: CGFloat) -> CALayer {
        let flying = CALayer()
        flying.contents = picture
        flying.contentsGravity = .resizeAspectFill
        flying.masksToBounds = true
        flying.cornerCurve = .continuous
        flying.cornerRadius = corner
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        flying.frame = frame
        flight.isHidden = false
        flight.layer?.addSublayer(flying)
        CATransaction.commit()
        return flying
    }

    /// Explicit: a layer added in this pass has nothing for an implicit animation to start from.
    private func fly(_ flying: CALayer, to frame: CGRect, corner: CGFloat, duration: TimeInterval, done: @escaping @MainActor () -> Void) {
        let from = (position: flying.position, bounds: flying.bounds, corner: flying.cornerRadius)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        CATransaction.setCompletionBlock { [weak self] in
            MainActor.assumeIsolated {
                self?.flight.isHidden = true
                done()
            }
        }
        flying.frame = frame
        flying.cornerRadius = corner
        let timing = CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.2, 1)
        for (path, start, end) in [("position", NSValue(point: from.position), NSValue(point: flying.position)),
                                   ("bounds", NSValue(rect: from.bounds), NSValue(rect: flying.bounds)),
                                   ("cornerRadius", NSNumber(value: from.corner), NSNumber(value: corner))] as [(String, Any, Any)] {
            let animation = CABasicAnimation(keyPath: path)
            animation.fromValue = start
            animation.toValue = end
            animation.duration = duration
            animation.timingFunction = timing
            flying.add(animation, forKey: path)
        }
        CATransaction.commit()
    }

    // MARK: Moving through

    private func page(_ at: Int) -> (any MediaPage)? {
        guard gallery.items.indices.contains(at) else { return nil }
        if let page = pages[at] { return page }
        let item = gallery.items[at]
        let page: any MediaPage
        switch item.kind {
        case .video:
            let video = VideoPage(item: item, context: context)
            page = video
        case .pdf:
            page = PDFPage(item: item, context: context)
        default:
            let image = ImagePage(item: item, context: context)
            image.onSwipe = { [weak self] event in self?.swiped(event) }
            image.onPinchClosed = { [weak self] in self?.close() }
            page = image
        }
        page.insets = roomInsets
        pages[at] = page
        track.addSubview(page)
        return page
    }

    /// The pages near this one exist, the rest go; what shows is what `index` says.
    private func show(animated: Bool, from direction: Int = 0) {
        for at in pages.keys where abs(at - index) > 1 {
            pages[at]?.showing(false)
            pages[at]?.removeFromSuperview()
            pages[at] = nil
        }
        for at in [index - 1, index, index + 1] { _ = page(at) }
        for (at, page) in pages {
            page.insets = roomInsets
            page.frame = CGRect(x: CGFloat(at - index) * bounds.width, y: 0, width: bounds.width, height: bounds.height)
            page.showing(at == index)
        }
        let item = gallery.items[index]
        titleLabel.stringValue = item.name
        countLabel.stringValue = gallery.items.count > 1 ? "\(index + 1) / \(gallery.items.count)" : ""
        previous.isEnabled = index > 0
        next.isEnabled = index < gallery.items.count - 1
        strip.select(index)
        needsLayout = true
        buttons.forEach { $0.needsDisplay = true }
        if animated, direction != 0 {
            slideTrack(from: CGFloat(direction) * bounds.width, settle: 0.32)
        } else {
            stopSlide()
            track.frame.origin.x = 0
        }
    }

    func go(_ step: Int) { go(to: index + step) }

    private func go(to target: Int) {
        guard target != index, gallery.items.indices.contains(target) else {
            if !gallery.items.indices.contains(target) { bounce(target < index ? 1 : -1) }
            return
        }
        let step = target - index
        // Coming from far along the strip, only the neighbor slides in.
        index = target
        show(animated: true, from: step > 0 ? 1 : -1)
    }

    /// There is nothing further that way.
    private func bounce(_ direction: CGFloat) {
        stopSlide()
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.1
            track.animator().frame.origin.x = direction * 28
        }, completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.18
                    self?.track.animator().frame.origin.x = 0
                }
            }
        })
    }

    private func swiped(_ event: NSEvent) {
        // A mouse's wheel tells no gesture: enough of it sideways is one step, and what follows
        // of the same turn does nothing.
        if !event.hasPreciseScrollingDeltas || (event.phase.isEmpty && event.momentumPhase.isEmpty) {
            guard abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY), event.timestamp - lastWheelStep > 0.35 else { return }
            wheel += event.scrollingDeltaX
            guard abs(wheel) >= (event.hasPreciseScrollingDeltas ? 100 : 1) else { return }
            go(wheel > 0 ? -1 : 1)
            wheel = 0
            lastWheelStep = event.timestamp
            return
        }
        // The fingers are off once the glide after them begins, whether or not their end came.
        if !event.momentumPhase.isEmpty {
            if swiping { letGo(at: event.timestamp) }
            return
        }
        switch event.phase {
        case .mayBegin, .began, .changed:
            // Fingers down, or moving again after resting: the track stops where it shows, a slide
            // still under way included, and follows them from there.
            if !swiping { catchTrack(at: event.timestamp) }
            swiping = true
            follow(event)
        case .ended, .cancelled:
            if swiping { letGo(at: event.timestamp) }
        default:
            break
        }
    }

    private func catchTrack(at time: TimeInterval) {
        stopSlide()
        swipe = track.frame.minX
        swipeSpeed = 0
        lastSwipe = time
    }

    private func letGo(at time: TimeInterval) {
        swipeQuiet?.cancel()
        swiping = false
        settle(at: time)
    }

    private func follow(_ event: NSEvent) {
        // A gesture whose end never comes (it has been seen not to) still lets go once it is still.
        swipeQuiet?.cancel()
        let quiet = DispatchWorkItem { [weak self] in
            guard let self, self.swiping else { return }
            self.letGo(at: self.lastSwipe + 1)
        }
        swipeQuiet = quiet
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: quiet)
        let delta = event.scrollingDeltaX
        swipe += delta
        let elapsed = event.timestamp - lastSwipe
        if delta != 0, elapsed > 0 { swipeSpeed = swipeSpeed * 0.5 + delta / elapsed * 0.5 }
        lastSwipe = event.timestamp
        let edge = (swipe > 0 && index == 0) || (swipe < 0 && index == gallery.items.count - 1)
        track.frame.origin.x = edge ? swipe * 0.28 : swipe
    }

    /// Let go: on to the next past a sixth of the width or flicked that way, else back.
    private func settle(at time: TimeInterval) {
        let speed = time - lastSwipe < 0.1 ? swipeSpeed : 0
        let far = bounds.width * 0.16
        var step = swipe < -far ? 1 : swipe > far ? -1 : 0
        if step == 0, abs(speed) > 600, abs(swipe) > 8, (speed < 0) == (swipe < 0) { step = speed < 0 ? 1 : -1 }
        let target = index + step
        if step != 0, gallery.items.indices.contains(target) {
            let from = track.frame.origin.x
            index = target
            show(animated: false)
            track.frame.origin.x = from + CGFloat(step) * bounds.width
        }
        slideTrack(from: track.frame.origin.x, settle: 0.32)
    }

    /// The track slides back to rest from `x` on a spring added over its place, as the cards
    /// move (`CardMotion`): fingers can catch it anywhere (`stopSlide()`), and layout never ends it.
    private func slideTrack(from x: CGFloat, settle: CFTimeInterval) {
        stopSlide()
        track.frame.origin.x = 0
        guard let layer = track.layer else { return }
        CardMotion.slide(layer, by: CGPoint(x: x, y: 0), settle: settle)
    }

    /// The track stays where it shows now, a slide under way stopped there.
    private func stopSlide() {
        guard let layer = track.layer, layer.animationKeys()?.isEmpty == false else { return }
        let shown = track.frame.minX + (layer.presentation()?.position.x ?? layer.position.x) - layer.position.x
        layer.removeAllAnimations()
        track.frame.origin.x = shown
    }

    // MARK: Keys

    private func watchKeys() {
        keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, event.window === self.window else { return event }
            return self.handle(event) ? nil : event
        }
    }

    private func handle(_ event: NSEvent) -> Bool {
        let command = event.modifierFlags.contains(.command)
        let current = pages[index]
        let video = current as? VideoPage
        switch (event.keyCode, command) {
        // Escape, and ⌘W: closing the viewer, not the window under it.
        case (53, _), (13, true): close()
        case (49, false):
            if let video { video.stage.toggle() } else { close() }
        case (123, false):
            if let video, MediaPlayback.shared.isPlaying, video.stage.isShowingPlayback { MediaPlayback.shared.skip(-5) } else { go(-1) }
        case (124, false):
            if let video, MediaPlayback.shared.isPlaying, video.stage.isShowingPlayback { MediaPlayback.shared.skip(5) } else { go(1) }
        case (24, true), (69, true): current?.zoom(by: 1.4)
        case (27, true), (78, true): current?.zoom(by: 1 / 1.4)
        case (29, true): current?.zoomToFit()
        case (8, true): copyItem()
        case (1, true): saveItem()
        default: return false
        }
        showChrome()
        return true
    }

    override var acceptsFirstResponder: Bool { true }
    /// A click on nothing closes it.
    override func mouseDown(with event: NSEvent) {
        guard !closing, event.clickCount == 1 else { return }
        let point = convert(event.locationInWindow, from: nil)
        if let page = pages[index], !page.convert(page.fittedFrame, to: self).contains(point) { close() }
    }
    /// A swipe over a video, or beside what shows.
    override func scrollWheel(with event: NSEvent) { swiped(event) }
    override func magnify(with event: NSEvent) {}

    // MARK: Controls

    private var roomInsets: NSEdgeInsets {
        NSEdgeInsets(top: 56, left: 72, bottom: gallery.items.count > 1 ? 84 : 28, right: 72)
    }

    private func setChrome(alpha: CGFloat) {
        for view in chrome { view.alphaValue = alpha }
    }

    private func showChrome() {
        if !chromeShown {
            chromeShown = true
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.16
                for view in chrome { view.animator().alphaValue = 1 }
            }
        }
        scheduleHide()
    }

    private func scheduleHide() {
        hideTimer?.invalidate()
        hideTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, !self.closing, !self.pointerOnChrome else { return }
                self.chromeShown = false
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.3
                    for view in self.chrome { view.animator().alphaValue = 0 }
                }
            }
        }
    }

    private var pointerOnChrome: Bool {
        guard let window else { return false }
        let point = convert(window.mouseLocationOutsideOfEventStream, from: nil)
        return [actionsGlass, previous, next, strip].contains { $0.frame.contains(point) }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .activeInKeyWindow, .inVisibleRect], owner: self))
    }
    override func mouseMoved(with event: NSEvent) { showChrome() }

    // MARK: Layout

    override func layout() {
        super.layout()
        backdrop.frame = bounds
        shade.frame = bounds
        // Only its size: setting where it is would end a slide under way at once.
        if track.frame.size != bounds.size { track.frame = CGRect(x: track.frame.minX, y: 0, width: bounds.width, height: bounds.height) }
        flight.frame = bounds
        for (at, page) in pages {
            page.frame = CGRect(x: CGFloat(at - index) * bounds.width, y: 0, width: bounds.width, height: bounds.height)
        }
        // Past the window's buttons, as its title is.
        let actionWidth = CGFloat(buttons.count) * BarButton.size.width + 8
        actionsGlass.frame = CGRect(x: bounds.width - actionWidth - 12, y: 6, width: actionWidth, height: 40)
        actions.frame = CGRect(origin: .zero, size: actionsGlass.frame.size)
        for (index, button) in buttons.enumerated() {
            button.frame = CGRect(x: 4 + CGFloat(index) * BarButton.size.width, y: 4, width: BarButton.size.width, height: BarButton.size.height)
        }
        let left: CGFloat = 92
        let countWidth = ceil(countLabel.intrinsicContentSize.width) + 6
        let titleWidth = min(ceil(titleLabel.intrinsicContentSize.width) + 6, max(0, actionsGlass.frame.minX - left - countWidth - 24))
        titleLabel.frame = CGRect(x: left, y: 17, width: titleWidth, height: 20)
        countLabel.frame = CGRect(x: left + titleWidth + 10, y: 18, width: countWidth, height: 18)
        let single = gallery.items.count < 2
        for view in [previous, next, strip] as [NSView] { view.isHidden = single }
        // Beside what shows, in the middle of its room.
        let middle = (roomInsets.top + bounds.height - roomInsets.bottom) / 2
        previous.frame = CGRect(x: 16, y: middle - 20, width: 40, height: 40)
        next.frame = CGRect(x: bounds.width - 56, y: middle - 20, width: 40, height: 40)
        let stripWidth = min(bounds.width - 120, strip.fittingWidth)
        strip.frame = CGRect(x: bounds.midX - stripWidth / 2, y: bounds.height - 64 - 12, width: stripWidth, height: 64)
    }
}
