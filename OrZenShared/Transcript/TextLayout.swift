#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// Measures text the way the transcript's text views lay it out: TextKit 1, no padding, so a
/// row's height and what it draws always agree. One instance per thread.
final class TextMeasurer {
    private let storage = NSTextStorage()
    private let layout = NSLayoutManager()
    private let container = NSTextContainer()

    init() {
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
    }

    func size(_ text: NSAttributedString, width: CGFloat) -> CGSize {
        guard text.length > 0 else { return .zero }
        container.size = CGSize(width: max(1, width), height: .greatestFiniteMagnitude)
        storage.setAttributedString(text)
        layout.ensureLayout(for: container)
        let used = layout.usedRect(for: container)
        // To the right edge: lines indented throughout, as a quote's are, start past zero.
        return CGSize(width: ceil(used.maxX), height: ceil(used.height))
    }

    func lines(_ text: NSAttributedString, width: CGFloat) -> [TextLine] {
        _ = size(text, width: width)
        return Self.lines(container)
    }

    static func lines(_ container: NSTextContainer) -> [TextLine] {
        guard let layout = container.layoutManager else { return [] }
        var lines: [TextLine] = []
        layout.enumerateLineFragments(forGlyphRange: layout.glyphRange(for: container)) { fragment, used, _, glyphs, _ in
            let end = NSMaxRange(layout.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil))
            lines.append(TextLine(end: end, foot: fragment.maxY, height: fragment.height, width: used.maxX))
        }
        return lines
    }

    #if os(macOS)
    /// The width of the widest piece of `text` a line cannot break inside.
    func longestWord(_ text: NSAttributedString) -> CGFloat {
        guard size(text, width: 10_000).width > 0 else { return 0 }
        let string = text.string as NSString
        let pieces = CFStringTokenizerCreate(nil, string, CFRange(location: 0, length: string.length), kCFStringTokenizerUnitLineBreak, nil)
        var widest: CGFloat = 0
        while !CFStringTokenizerAdvanceToNextToken(pieces).isEmpty {
            let piece = CFStringTokenizerGetCurrentTokenRange(pieces)
            var range = NSRange(location: piece.location, length: piece.length)
            // The space a line ends on takes no room.
            while range.length > 0, let end = Unicode.Scalar(string.character(at: NSMaxRange(range) - 1)), CharacterSet.whitespacesAndNewlines.contains(end) { range.length -= 1 }
            guard range.length > 0 else { continue }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            widest = max(widest, layout.boundingRect(forGlyphRange: glyphs, in: container).width)
        }
        return ceil(widest)
    }
    #endif
}

/// A row's text laid out on its own (TextKit 1: storage, layout manager, container), off the main
/// thread, for a view to take over as it is. Used by one thread at a time: the build that makes
/// it, then the view that shows it.
final class LaidOutText: @unchecked Sendable {
    let storage: NSTextStorage
    let container: NSTextContainer
    let size: CGSize

    init(_ text: NSAttributedString, width: CGFloat) {
        storage = NSTextStorage(attributedString: text)
        let layout = ChosenTextLayout()
        container = NSTextContainer(size: CGSize(width: max(1, width), height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        // The view shows it at the width it was laid out to; following the view's frame, the
        // container would be laid out again.
        container.widthTracksTextView = false
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
        layout.ensureLayout(for: container)
        let used = layout.usedRect(for: container)
        size = CGSize(width: ceil(used.maxX), height: ceil(used.height))
    }
}

#if os(macOS)
/// Lays out a transcript text on the Mac: chosen words always on the system's chosen-text color,
/// which lets the glass under the transcript show through, not the opaque gray AppKit gives a
/// text that is not the window's focus. Words chosen across rows lie in several texts, only one of
/// them the focus: without this the passage came in two colors, all gray while the window was
/// behind.
final class ChosenTextLayout: NSLayoutManager {
    override func fillBackgroundRectArray(_ rectArray: UnsafePointer<NSRect>, count rectCount: Int, forCharacterRange charRange: NSRange, color: NSColor) {
        // The gray AppKit passes for a text not the focus, under either of its names.
        guard color == .unemphasizedSelectedContentBackgroundColor || color == .unemphasizedSelectedTextBackgroundColor else {
            return super.fillBackgroundRectArray(rectArray, count: rectCount, forCharacterRange: charRange, color: color)
        }
        let chosen = NSColor.selectedTextBackgroundColor
        chosen.setFill()
        super.fillBackgroundRectArray(rectArray, count: rectCount, forCharacterRange: charRange, color: chosen)
    }
}
#else
typealias ChosenTextLayout = NSLayoutManager
#endif

/// What a transcript text draws behind its letters, on the Mac and the phone alike: the fills of
/// words of code, each link's line, the tints of a change's lines, and the bars beside quotes.
enum TextDecorations {
    static func draw(_ storage: NSTextStorage, layout: NSLayoutManager, container: NSTextContainer, origin: CGPoint, width: CGFloat,
                     scale: CGFloat, upTo end: Int? = nil, in rect: CGRect) {
        let whole = NSRange(location: 0, length: min(storage.length, end ?? storage.length))
        guard whole.length > 0 else { return }
        InlineCode.fill(storage, layout: layout, container: container, origin: origin, in: whole, rect)
        underlineLinks(storage, layout: layout, container: container, origin: origin, scale: scale, in: whole, rect)
        storage.enumerateAttribute(TextStyles.tintKey, in: whole) { value, range, _ in
            guard let tint = value as? PlatformColor else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            var band = CGRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { fragment, _, _, _, _ in band = band.union(fragment) }
            guard !band.isNull else { return }
            Drawing.fill(CGRect(x: 0, y: band.minY + origin.y, width: width, height: band.height).intersection(rect), radius: 0, color: tint)
        }
        storage.enumerateAttribute(TextStyles.quoteKey, in: whole) { value, range, _ in
            guard value != nil else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            var band = CGRect.null
            layout.enumerateLineFragments(forGlyphRange: glyphs) { fragment, _, _, _, _ in band = band.union(fragment) }
            guard !band.isNull else { return }
            let bar = CGRect(x: origin.x + 2, y: band.minY + origin.y + 3, width: 2.5, height: max(0, band.height - 6))
            guard bar.intersects(rect) else { return }
            Drawing.fill(bar, radius: 1.25, color: Theme.quoteBar)
        }
    }

    /// Each link's line, 3 under its baseline: below the strokes of Chinese characters, which reach
    /// down to where the font puts an underline, and the line is what sets a link apart.
    private static func underlineLinks(_ storage: NSTextStorage, layout: NSLayoutManager, container: NSTextContainer, origin: CGPoint,
                                       scale: CGFloat, in whole: NSRange, _ rect: CGRect) {
        storage.enumerateAttribute(TextStyles.linkKey, in: whole) { value, range, _ in
            // A changed file's line is a link without the line: its look says what it is.
            // A quote in your message too: its bar says what it is.
            let link = (value as? URL)?.absoluteString ?? (value as? String) ?? ""
            guard value != nil, !link.hasPrefix(DiffLink.prefix), !link.hasPrefix(QuoteLink.prefix) else { return }
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            layout.enumerateLineFragments(forGlyphRange: glyphs) { line, _, _, lineGlyphs, _ in
                let part = NSIntersectionRange(lineGlyphs, glyphs)
                guard part.length > 0 else { return }
                let box = layout.boundingRect(forGlyphRange: part, in: container)
                let baseline = line.minY + layout.location(forGlyphAt: part.location).y
                let under = CGRect(x: box.minX + origin.x, y: (round((baseline + 3) * scale) / scale) + origin.y, width: box.width, height: 1)
                guard under.intersects(rect) else { return }
                Drawing.fill(under, radius: 0, color: Theme.linkLine)
            }
        }
    }
}

/// The rounded fill behind words of code inside a sentence (`TextStyles.codeKey`).
enum InlineCode {
    /// Fills each code run's box on every line it spans: as tall as its letters and a little more,
    /// centered where the line's glyphs sit, kept inside the text's width.
    static func fill(_ storage: NSTextStorage, layout: NSLayoutManager, container: NSTextContainer, origin: CGPoint, in whole: NSRange, _ rect: CGRect) {
        let padding = TextStyles.codePadding
        storage.enumerateAttribute(TextStyles.codeKey, in: whole) { value, range, _ in
            guard value != nil, let font = storage.attribute(.font, at: range.location, effectiveRange: nil) as? PlatformFont else { return }
            let height = ceil(font.ascender - font.descender) + 3
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            // Line by line, around the glyphs themselves: a run that wraps starts its next line
            // where that line's text starts, not at the line's edge (a list's numbers stand there).
            layout.enumerateLineFragments(forGlyphRange: glyphs) { _, _, _, lineGlyphs, _ in
                let part = NSIntersectionRange(lineGlyphs, glyphs)
                guard part.length > 0 else { return }
                let line = layout.boundingRect(forGlyphRange: part, in: container)
                // The last character's kerning, room for what comes after, is part of the glyphs'
                // box: the fill stops `padding` past the letters whatever that room is.
                let kern = (storage.attribute(.kern, at: NSMaxRange(range) - 1, effectiveRange: nil) as? CGFloat) ?? 0
                let trailing = NSMaxRange(part) == NSMaxRange(glyphs) ? kern : 0
                let left = max(line.minX - padding, 0)
                let right = min(line.maxX + padding - trailing, container.size.width)
                let box = CGRect(x: left, y: line.midY - height / 2, width: right - left, height: height).offsetBy(dx: origin.x, dy: origin.y)
                guard box.intersects(rect) else { return }
                Drawing.fill(box, radius: 4, color: Theme.inlineCode)
            }
        }
    }
}

/// Draws text with TextKit, inline code fills included, where no text view is wanted: the cells
/// of a table. Main thread only.
@MainActor
final class TextDrawer {
    static let shared = TextDrawer()
    private let storage = NSTextStorage()
    private let layout = NSLayoutManager()
    private let container = NSTextContainer()

    private init() {
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        storage.addLayoutManager(layout)
    }

    private func lay(_ text: NSAttributedString, in rect: CGRect) {
        container.size = CGSize(width: max(1, rect.width), height: .greatestFiniteMagnitude)
        storage.setAttributedString(text)
    }

    /// The place between two characters of `text` laid out in `rect` nearest a point.
    func index(at point: CGPoint, in text: NSAttributedString, rect: CGRect) -> Int {
        guard text.length > 0 else { return 0 }
        lay(text, in: rect)
        var past: CGFloat = 0
        let character = layout.characterIndex(for: CGPoint(x: point.x - rect.minX, y: max(0, point.y - rect.minY)), in: container,
                                              fractionOfDistanceBetweenInsertionPoints: &past)
        let whole = (text.string as NSString).rangeOfComposedCharacterSequence(at: min(character, text.length - 1))
        return past > 0.5 ? NSMaxRange(whole) : whole.location
    }

    /// Where words of `text` laid out in `rect` are marked as chosen, a rectangle a line.
    func marks(of range: NSRange, in text: NSAttributedString, rect: CGRect) -> [CGRect] {
        guard range.length > 0 else { return [] }
        lay(text, in: rect)
        var found: [CGRect] = []
        let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        layout.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: glyphs, in: container) { box, _ in
            found.append(box.offsetBy(dx: rect.minX, dy: rect.minY))
        }
        return found
    }

    /// The caret before a character of `text` laid out in `rect`.
    func caret(at index: Int, in text: NSAttributedString, rect: CGRect) -> CGRect {
        guard text.length > 0 else { return CGRect(x: rect.minX, y: rect.minY, width: 0, height: Theme.tableLine) }
        lay(text, in: rect)
        let after = index >= text.length
        let glyph = layout.glyphIndexForCharacter(at: after ? text.length - 1 : index)
        let line = layout.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
        let x = after ? layout.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container).maxX : line.minX + layout.location(forGlyphAt: glyph).x
        return CGRect(x: rect.minX + x, y: rect.minY + line.minY, width: 0, height: line.height)
    }

    /// As the answers' text is drawn: words of code on their fills, a link in the text's color
    /// with its quiet line; not in the system's blue, which a bare layout manager gives `.link`.
    func draw(_ text: NSAttributedString, in rect: CGRect, scale: CGFloat) {
        guard text.length > 0 else { return }
        lay(text, in: rect)
        let glyphs = layout.glyphRange(for: container)
        TextDecorations.draw(storage, layout: layout, container: container, origin: rect.origin, width: rect.width, scale: scale,
                             in: rect.insetBy(dx: -8, dy: -8))
        storage.removeAttribute(.link, range: NSRange(location: 0, length: storage.length))
        layout.drawGlyphs(forGlyphRange: glyphs, at: rect.origin)
    }

    /// Where the links of `text` laid out in `rect` are, a rectangle for each line of each, with
    /// their words.
    func links(in text: NSAttributedString, rect: CGRect) -> [TextLink] {
        // Most text has no link: laying it out to find none was nearly all a table's layout while
        // scrolling a long conversation on the phone (2026-12-04).
        var linked = false
        text.enumerateAttribute(TextStyles.linkKey, in: NSRange(location: 0, length: text.length)) { value, _, stop in
            if value != nil { linked = true; stop.pointee = true }
        }
        guard linked else { return [] }
        lay(text, in: rect)
        var found: [TextLink] = []
        storage.enumerateAttribute(TextStyles.linkKey, in: NSRange(location: 0, length: storage.length)) { value, range, _ in
            guard let link = (value as? URL)?.absoluteString ?? (value as? String), !link.isEmpty else { return }
            let words = (storage.string as NSString).substring(with: range)
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            layout.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0), in: container) { box, _ in
                found.append(TextLink(frame: box.offsetBy(dx: rect.minX, dy: rect.minY).insetBy(dx: -2, dy: -3), link: link, words: words))
            }
        }
        return found
    }
}

/// A link where it was drawn: its place, where it goes, and what it says.
struct TextLink {
    var frame: CGRect
    var link: String
    var words: String
}
