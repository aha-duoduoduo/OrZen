import AppKit

/// A subagent's face (`PixelFace`) in the text's ink. A working one moves on the shared clock while
/// it is on screen; with less motion asked for, it holds still.
final class PixelFaceView: NSView, PixelFaceTicking {
    private var face: PixelFace?
    private var mood = PixelFace.Mood.done
    private var seed = 0.0
    private var lit = Set<Int>()

    override init(frame: NSRect) {
        super.init(frame: frame)
        setAccessibilityElement(false)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func show(_ face: PixelFace, mood: PixelFace.Mood, seed: Double) {
        guard face != self.face || mood != self.mood || seed != self.seed else { return }
        (self.face, self.mood, self.seed) = (face, mood, seed)
        follow()
        tick(PixelFaceClock.now)
        needsDisplay = true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        follow()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    private var still: Bool { mood != .working || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    private func follow() {
        if window != nil, !still { PixelFaceClock.add(self) } else { PixelFaceClock.remove(self) }
    }

    func tick(_ time: Double) {
        guard let face else { return }
        let next = face.lit(mood, at: still ? 0 : time, seed: seed)
        guard next != lit else { return }
        lit = next
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let face, let context = NSGraphicsContext.current?.cgContext else { return }
        let side = min(bounds.width, bounds.height)
        var ink = Theme.t1.cgColor
        effectiveAppearance.performAsCurrentDrawingAppearance { ink = Theme.t1.cgColor }
        face.draw(in: context, rect: CGRect(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2, width: side, height: side),
                  mood: mood, lit: lit, ink: ink)
    }
}
