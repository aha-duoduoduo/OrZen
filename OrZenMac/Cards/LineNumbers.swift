import AppKit

/// The numbers of a file's lines, in a column at the left of its text: the column is kept out of
/// the text's container (`keepRoom(in:)`), so a line's rows and its marks start after it; the text
/// view draws the numbers there behind the text (`draw(in:rect:)`), one at the first row of each
/// line, none on what a long line wraps to.
@MainActor
final class LineNumbers {
    /// The code's own font, its numbers on the code's baselines.
    private let font = Theme.mono
    /// Where each line starts in the text.
    private let starts: [Int]
    /// The column's width: room for the largest number and a gap before the text.
    let width: CGFloat

    init(_ text: String) {
        let string = text as NSString
        var found = [0]
        var at = 0
        while at < string.length {
            let next = string.range(of: "\n", range: NSRange(location: at, length: string.length - at))
            guard next.location != NSNotFound else { break }
            at = next.location + 1
            if at < string.length { found.append(at) }
        }
        starts = found
        let digits = max(2, String(found.count).count)
        width = ceil(("8" as NSString).size(withAttributes: [.font: font]).width) * CGFloat(digits) + 14
    }

    /// The column kept out of the text, the whole of its height.
    func keepRoom(in container: NSTextContainer) {
        container.exclusionPaths = [NSBezierPath(rect: CGRect(x: 0, y: 0, width: width, height: 10_000_000))]
    }

    /// The same text, each line wrapping under itself where it was cut.
    static func wrapping(_ text: NSAttributedString) -> NSAttributedString {
        let result = NSMutableAttributedString(attributedString: text)
        result.enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: result.length)) { value, range, _ in
            let style = ((value as? NSParagraphStyle) ?? .default).mutableCopy() as! NSMutableParagraphStyle
            style.lineBreakMode = .byWordWrapping
            result.addAttribute(.paragraphStyle, value: style, range: range)
        }
        return result
    }

    /// The numbers of the lines in `rect`, right-aligned in the column, on their first rows' baselines.
    func draw(in view: NSTextView, rect: NSRect) {
        guard let layout = view.layoutManager, let container = view.textContainer, layout.numberOfGlyphs > 0 else { return }
        let origin = view.textContainerOrigin
        let glyphs = layout.glyphRange(forBoundingRect: rect.offsetBy(dx: -origin.x, dy: -origin.y), in: container)
        let characters = layout.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
        // The first line in view: the last start at or before its first character.
        var low = 0, high = starts.count - 1
        while low < high {
            let middle = (low + high + 1) / 2
            if starts[middle] <= characters.location { low = middle } else { high = middle - 1 }
        }
        let attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: Theme.t3]
        let right = origin.x + width - 10
        var line = low
        while line < starts.count, starts[line] <= NSMaxRange(characters) {
            let glyph = layout.glyphIndexForCharacter(at: starts[line])
            guard glyph < layout.numberOfGlyphs else { break }
            let fragment = layout.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
            let baseline = origin.y + fragment.minY + layout.location(forGlyphAt: glyph).y
            let number = String(line + 1) as NSString
            number.draw(at: CGPoint(x: right - number.size(withAttributes: attributes).width, y: baseline - font.ascender), withAttributes: attributes)
            line += 1
        }
    }
}
