import AppKit

/// The composer turned into the reasoning effort's bar (`EffortDots` draws it and keeps its
/// state, shared with the phone). Dragging or clicking picks a level; letting go takes it, and the
/// composer comes back a moment later, or, while the pointer stays on the bar, once it leaves. The
/// arrow keys step through the levels; Return or Escape puts the composer back.
@MainActor
final class EffortBar: NSView {
    private var dots = EffortDots()
    var levels: [String] { dots.levels }
    var onChoose: ((String) -> Void)?
    var onDone: (() -> Void)?

    private var dragging = false
    private var hovering = false
    private var closeWhenLeft = false
    private var doneSoon: DispatchWorkItem?
    private var link: CADisplayLink?
    private var lastStep = CACurrentMediaTime()

    override var isFlipped: Bool { true }
    override var acceptsFirstResponder: Bool { true }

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

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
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

    func close() {
        closeWhenLeft = false
        doneSoon?.cancel()
        link?.invalidate()
        link = nil
    }
}
