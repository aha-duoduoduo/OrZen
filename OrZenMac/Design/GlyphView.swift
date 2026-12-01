import AppKit
import SwiftUI

/// An AppKit glyph. The running arc turns on the render server, so it costs nothing per frame.
final class GlyphView: NSView {
    var glyph: Glyph? { didSet { if glyph != oldValue { refresh() } } }
    private let arc = CAShapeLayer()
    /// A step's symbol, as a picture of its own size.
    private let picture = CALayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.addSublayer(arc)
        layer?.addSublayer(picture)
        arc.fillColor = nil
        arc.lineCap = .round
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func layout() {
        super.layout()
        arc.frame = bounds
        let side = min(bounds.width, bounds.height)
        let scale = side / 16
        let path = CGMutablePath()
        // A little over half a turn: at three quarters it read, standing still, as the ring of a
        // conversation's context three quarters full.
        path.addArc(center: CGPoint(x: bounds.midX, y: bounds.midY), radius: 6 * scale, startAngle: 0, endAngle: 3.67, clockwise: false)
        arc.path = path
        arc.lineWidth = 1.6 * scale
        showPicture()
    }

    private func showPicture() {
        guard case .symbol(let name, let tone) = glyph else { picture.contents = nil; return }
        effectiveAppearance.performAsCurrentDrawingAppearance {
            StepSymbols.show(name, color: Self.color(tone), on: picture, bounds: bounds, scale: window?.backingScaleFactor ?? 2)
        }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refresh()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        refresh()
    }

    private func refresh() {
        let spinning = glyph == .running || glyph == .working
        arc.isHidden = !spinning
        effectiveAppearance.performAsCurrentDrawingAppearance {
            arc.strokeColor = (glyph == .working ? Theme.t2 : Theme.t1).cgColor
        }
        showPicture()
        if spinning, window != nil, arc.animation(forKey: "spin") == nil {
            arc.addTurn(period: 1, forKey: "spin")
        } else if !spinning {
            arc.removeAnimation(forKey: "spin")
        }
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        if case .symbol = glyph { return }
        guard let glyph, glyph != .running, glyph != .working, let context = NSGraphicsContext.current?.cgContext else { return }
        let side = min(bounds.width, bounds.height)
        context.translateBy(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2)
        GlyphDrawing.draw(glyph, in: context, size: side)
    }

    /// A step's symbol in its tone: the steps' gray, lit while it runs, red when it failed.
    static func color(_ tone: SymbolTone) -> PlatformColor {
        switch tone {
        case .quiet: Theme.t2
        case .live: Theme.t1
        case .failed: Theme.stepFail
        }
    }
}

/// The same glyph in SwiftUI.
struct GlyphIcon: NSViewRepresentable {
    var glyph: Glyph
    var size: CGFloat = Theme.iconSize

    func makeNSView(context: Context) -> GlyphView { GlyphView(frame: NSRect(x: 0, y: 0, width: size, height: size)) }
    func updateNSView(_ view: GlyphView, context: Context) { view.glyph = glyph }
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: GlyphView, context: Context) -> CGSize? { CGSize(width: size, height: size) }
}
