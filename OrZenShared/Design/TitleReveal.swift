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

    func leaving(at time: CFTimeInterval) -> Bool { time - start < Self.leave }

    func old(at time: CFTimeInterval) -> (shown: CGFloat, blur: CGFloat) {
        let done = Self.eased((time - start) / Self.leave)
        return (1 - done, Self.blur * done)
    }

    func character(_ index: Int, at time: CFTimeInterval) -> (shown: CGFloat, blur: CGFloat) {
        let done = Self.eased((time - start - Self.leave - Self.stagger * Double(index)) / Self.arrive)
        return (done, Self.blur * (1 - done))
    }

    private static func eased(_ progress: Double) -> CGFloat {
        let clamped = min(max(progress, 0), 1)
        return CGFloat(1 - pow(1 - clamped, 3))
    }
}

enum BlurredLine {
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
                context.setShadow(offset: CGSize(width: -far * base, height: 0), blur: blur * 2 * base,
                                  color: color.copy(alpha: color.alpha * amount))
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
