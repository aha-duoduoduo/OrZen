#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// A title a model wrote replacing the one shown, as Claude's desktop app changes a title: the old
/// one goes as a whole into a blur over `leave`, then the new one's characters come out of a blur
/// one after another, each over `arrive`, `stagger` apart.
struct TitleReveal {
    let old: String
    let target: String
    private let count: Int
    private let start: CFTimeInterval
    private static let leave = 0.2
    private static let arrive = 0.09
    private static let stagger = 0.03
    /// How blurred, as CSS's `blur()`, a character is at its faintest.
    private static let blur: CGFloat = 6

    init(from old: String, to new: String, at time: CFTimeInterval) {
        self.old = old
        target = new
        count = new.count
        start = time
    }

    func isOver(at time: CFTimeInterval) -> Bool {
        time - start >= Self.leave + Self.stagger * Double(max(count - 1, 0)) + Self.arrive
    }

    /// Whether the old title still shows.
    func leaving(at time: CFTimeInterval) -> Bool { time - start < Self.leave }

    /// The old title as it goes: how much of it shows, how blurred.
    func old(at time: CFTimeInterval) -> (shown: CGFloat, blur: CGFloat) {
        let done = Self.eased((time - start) / Self.leave)
        return (1 - done, Self.blur * done)
    }

    /// The `index`th character of the new one: how much of it shows, how blurred.
    func character(_ index: Int, at time: CFTimeInterval) -> (shown: CGFloat, blur: CGFloat) {
        let done = Self.eased((time - start - Self.leave - Self.stagger * Double(index)) / Self.arrive)
        return (done, Self.blur * (1 - done))
    }

    /// Quick at first, settling at the end: CSS's ease-out-cubic, `cubic-bezier(.215, .61, .355, 1)`.
    private static func eased(_ progress: Double) -> CGFloat {
        let clamped = min(max(progress, 0), 1)
        return CGFloat(1 - pow(1 - clamped, 3))
    }
}

/// A line of text drawn a character at a time, each with how much of it shows and how blurred it
/// is, as CSS's `blur()`: a blurred character is drawn as its own shadow, cast from far off the
/// line. Mac and phone alike; the caller fits the line to its width first.
enum BlurredLine {
    /// `line` drawn from `origin` (the top left of its line box, in a context whose y runs down),
    /// `look` taking the character's place in the line. `base`: how many of the context's base units,
    /// in which a shadow is offset and blurred, make one of its own: a Mac view's base takes in the
    /// screen's scale and its drawing does not (1), a phone's view draws at the screen's scale and
    /// its base is in points (1 as well, its drawing's scale over the screen's).
    @MainActor static func draw(_ line: NSAttributedString, at origin: CGPoint, height: CGFloat, in context: CGContext, base: CGFloat,
                                look: (Int) -> (shown: CGFloat, blur: CGFloat)) {
        let typeset = CTLineCreateWithAttributedString(line)
        var ascent: CGFloat = 0
        CTLineGetTypographicBounds(typeset, &ascent, nil, nil)
        let text = line.string as NSString
        let far: CGFloat = 10_000
        var location = 0, index = 0
        while location < text.length {
            let range = text.rangeOfComposedCharacterSequence(at: location)
            defer { location = NSMaxRange(range); index += 1 }
            let (amount, blur) = look(index)
            guard amount > 0.004 else { continue }
            let x = origin.x + CTLineGetOffsetForStringIndex(typeset, range.location, nil)
            let piece = NSMutableAttributedString(attributedString: line.attributedSubstring(from: range))
            let whole = NSRange(location: 0, length: piece.length)
            let color = ((piece.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? PlatformColor) ?? .black).cgColor
            let box = CGRect(x: x, y: origin.y, width: 1000, height: height)
            if blur > 0.05 {
                piece.addAttribute(NSAttributedString.Key(kCTForegroundColorAttributeName as String), value: color.copy(alpha: 1) ?? color, range: whole)
                let glyphs = CTLineCreateWithAttributedString(piece)
                context.saveGState()
                // CSS's blur is a deviation, a shadow's blur about twice one.
                context.setShadow(offset: CGSize(width: -far * base, height: 0), blur: blur * 2 * base,
                                  color: color.copy(alpha: color.alpha * amount))
                // The context's y runs down; a line's glyphs are drawn up from its baseline.
                context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
                context.textPosition = CGPoint(x: x + far, y: origin.y + ascent)
                CTLineDraw(glyphs, context)
                context.restoreGState()
            } else {
                piece.addAttribute(.foregroundColor, value: Self.color(color.copy(alpha: color.alpha * amount) ?? color), range: whole)
                piece.draw(with: box, options: [.usesLineFragmentOrigin], context: nil)
            }
        }
    }

    private static func color(_ cgColor: CGColor) -> PlatformColor {
        #if os(macOS)
        NSColor(cgColor: cgColor) ?? .black
        #else
        UIColor(cgColor: cgColor)
        #endif
    }
}
