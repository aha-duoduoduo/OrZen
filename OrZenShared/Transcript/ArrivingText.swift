#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// How a row's words show while an answer comes in at it: those not in full yet, and how much of each
/// does (`WordFade`); what has not come at all is last, as one.
typealias ArrivingWords = [(range: NSRange, shown: CGFloat)]

/// The last lines of a row an answer comes in at, from the first with a word not in full to the last
/// that shows at all. Each app draws them every frame in a view of their own (`ArrivingLines`), the
/// lines before them staying drawn: drawn again each frame, a paragraph took most of the Mac's main
/// thread (2026-12-14).
struct ArrivingText {
    /// Where they start in the text, and where they are in the row.
    let start: Int
    let frame: CGRect
    /// Where what has not come yet begins.
    let end: Int
    private let words: ArrivingWords

    init?(_ words: ArrivingWords, in container: NSTextContainer, width: CGFloat) {
        guard let layout = container.layoutManager, let length = layout.textStorage?.length, let first = words.map(\.range.location).min(), first < length else { return nil }
        self.words = words.filter { NSMaxRange($0.range) <= length }
        end = min(length, words.last.flatMap { $0.shown == 0 ? $0.range.location : nil } ?? length)
        var line = NSRange()
        let top = layout.lineFragmentRect(forGlyphAt: layout.glyphIndexForCharacter(at: first), effectiveRange: &line).minY
        start = layout.characterIndexForGlyph(at: line.location)
        let foot = layout.lineFragmentRect(forGlyphAt: layout.glyphIndexForCharacter(at: max(start, end - 1)), effectiveRange: nil).maxY
        frame = CGRect(x: 0, y: top, width: width, height: max(1, foot - top))
    }

    /// Draws them, in the row's own coordinates: the words in full, then each of the others as bright
    /// as it has come.
    func draw(_ container: NSTextContainer, scale: CGFloat, in rect: CGRect, context: CGContext) {
        guard let layout = container.layoutManager, let storage = layout.textStorage, end <= storage.length else { return }
        TextDecorations.draw(storage, layout: layout, container: container, origin: .zero, width: frame.width, scale: scale, upTo: end, in: rect)
        let first = words.map(\.range.location).min() ?? end
        draw(NSRange(location: start, length: max(0, first - start)), layout)
        for (range, shown) in words where shown > 0 {
            guard shown < 1 else { draw(range, layout); continue }
            context.saveGState()
            context.setAlpha(shown)
            draw(range, layout)
            context.restoreGState()
        }
    }

    private func draw(_ range: NSRange, _ layout: NSLayoutManager) {
        guard range.length > 0 else { return }
        let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        layout.drawBackground(forGlyphRange: glyphs, at: .zero)
        layout.drawGlyphs(forGlyphRange: glyphs, at: .zero)
    }
}

/// The view those lines are drawn in, over the row's text.
final class ArrivingLines: GlideView {
    private var text: ArrivingText?
    private var container: NSTextContainer?

    init() {
        super.init(frame: .zero)
        #if os(iOS)
        isOpaque = false
        backgroundColor = .clear
        isUserInteractionEnabled = false
        contentMode = .redraw
        #endif
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(_ text: ArrivingText?, _ container: NSTextContainer?, in row: GlideView) {
        self.text = text
        self.container = container
        isHidden = text == nil
        guard let text else { return }
        if superview == nil { row.addSubview(self) }
        if frame != text.frame { frame = text.frame }
        #if os(macOS)
        needsDisplay = true
        #else
        contentScaleFactor = row.contentScaleFactor
        setNeedsDisplay()
        #endif
    }

    #if os(macOS)
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    private var scale: CGFloat { window?.backingScaleFactor ?? 2 }
    private var context: CGContext? { NSGraphicsContext.current?.cgContext }
    #else
    private var scale: CGFloat { contentScaleFactor }
    private var context: CGContext? { UIGraphicsGetCurrentContext() }
    #endif

    override func draw(_ rect: CGRect) {
        guard let text, let container, let context else { return }
        context.translateBy(x: 0, y: -text.frame.minY)
        text.draw(container, scale: scale, in: rect.offsetBy(dx: 0, dy: text.frame.minY), context: context)
    }
}
