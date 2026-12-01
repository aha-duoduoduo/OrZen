import AppKit

/// The composer turned into the reasoning effort's bar (`EffortDots` draws it and keeps its
/// state, shared with the phone). Dragging or clicking picks a level; letting go takes it, and the
/// composer comes back a moment later, or, while the pointer stays on the bar, once it leaves. The
/// arrow keys step through the levels; Return or Escape puts the composer back.
@MainActor
final class EffortBar: NSView {
    private var dots = EffortDots()
    var levels: [String] { dots.levels }
    /// A level was taken.
    var onChoose: ((String) -> Void)?
    /// Done with the bar: the composer comes back.
    var onDone: (() -> Void)?

    private var dragging = false
    private var hovering = false
    /// A level was taken and the bar would go: it waits for the pointer to leave.
    private var closeWhenLeft = false
    /// Going back into the composer a moment after a level is taken: called off when the bar
    /// closes or opens again first.
    private var doneSoon: DispatchWorkItem?
    private var link: CADisplayLink?
    private var lastStep = CACurrentMediaTime()

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

    /// Shows `levels` with `current` taken; the fill grows to it from nothing.
    func open(levels: [String], current: String?) {
        dots.open(levels: levels, current: current)
        closeWhenLeft = false
        doneSoon?.cancel()
        animate()
        setAccessibilityElement(true)
        setAccessibilityRole(.slider)
        setAccessibilityLabel(String(localized: "思考强度"))
        setAccessibilityValue(dots.word)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        dots.draw(in: context, bounds: bounds, fill: Theme.sel, ink: Theme.t1, tick: Theme.t3.withAlphaComponent(0.6))
    }

    // MARK: Picking

    private func pick(_ index: Int) {
        guard dots.pick(index) else { return }
        setAccessibilityValue(dots.word)
        animate()
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        dragging = true
        follow(event)
    }

    override func mouseDragged(with event: NSEvent) { follow(event) }

    /// The fill follows the pointer; the word, the level nearest it.
    private func follow(_ event: NSEvent) {
        let before = dots.word
        dots.follow(x: convert(event.locationInWindow, from: nil).x, width: bounds.width)
        if dots.word != before { setAccessibilityValue(dots.word) }
        animate()
    }

    override func mouseUp(with event: NSEvent) {
        dragging = false
        dots.settle()
        animate()
        guard let level = dots.level else { return }
        onChoose?(level)
        // A moment to see it taken, longer at the top, then the composer comes back; not while
        // the pointer is still on the bar.
        doneSoon?.cancel()
        let done = DispatchWorkItem { [weak self] in
            guard let self, !self.dragging else { return }
            if self.hovering { self.closeWhenLeft = true } else { self.onDone?() }
        }
        doneSoon = done
        DispatchQueue.main.asyncAfter(deadline: .now() + (dots.atTop ? 2.2 : 1.1), execute: done)
    }

    override func keyDown(with event: NSEvent) {
        switch event.keyCode {
        case 123, 124:
            pick(dots.chosen + (event.keyCode == 124 ? 1 : -1))
            dots.settle()
            animate()
            if let level = dots.level { onChoose?(level) }
        case 36, 76, 53:
            onDone?()
        default:
            super.keyDown(with: event)
        }
    }

    // MARK: Pointer

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
        // Opened under the pointer, it gets no entry: where the pointer is decides.
        if let window { hovering = bounds.contains(convert(window.mouseLocationOutsideOfEventStream, from: nil)) }
    }

    override func mouseEntered(with event: NSEvent) { hovering = true }

    override func mouseExited(with event: NSEvent) {
        hovering = false
        guard closeWhenLeft else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self, self.closeWhenLeft, !self.hovering, !self.dragging else { return }
            self.closeWhenLeft = false
            self.onDone?()
        }
    }

    // MARK: Motion

    /// Runs frames while the bar shows: the dots always flow.
    private func animate() {
        needsDisplay = true
        guard link == nil, window != nil else { return }
        lastStep = CACurrentMediaTime()
        let link = displayLink(target: self, selector: #selector(step(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func step(_ link: CADisplayLink) {
        let now = CACurrentMediaTime()
        dots.step(elapsed: CGFloat(now - lastStep), now: now)
        lastStep = now
        needsDisplay = true
        if window == nil || isHidden {
            link.invalidate()
            self.link = nil
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            link?.invalidate()
            link = nil
        }
    }

    /// Stops the frames once it is out of sight.
    func close() {
        closeWhenLeft = false
        doneSoon?.cancel()
        link?.invalidate()
        link = nil
    }
}
