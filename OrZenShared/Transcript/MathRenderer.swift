#if os(macOS)
import AppKit
#else
import UIKit
#endif
import SwaTex
import SwaTexRender

/// Native LaTeX layout and drawing backed by SwaTex (CoreGraphics/CoreText, no WebView).
/// Safe on any thread: transcript layout measures formulas in the background and shares
/// `FormulaCache.shared` with the views that draw them.
enum MathRenderer {
    /// Vertical breathing room around standalone display formulas.
    static let blockPadding = PlatformInsets(top: 10, left: 0, bottom: 10, right: 0)
    /// Horizontal breathing room on each side of an inline formula so it never crowds adjacent text.
    static let inlineSidePad: CGFloat = 2

    /// KaTeX glyphs have a smaller x-height than SF Pro / PingFang, so inline math steps up
    /// slightly to match surrounding prose.
    static func inlineFontSize(for font: PlatformFont) -> CGFloat {
        (font.pointSize * 1.12 * 2).rounded() / 2
    }

    static func displayFontSize(for base: CGFloat = Theme.readSize) -> CGFloat {
        (base * 1.24 * 2).rounded() / 2
    }

    /// Measures a standalone display formula; returns nil when LaTeX fails to parse so callers
    /// fall back to showing the original raw text.
    static func displayMetrics(_ latex: String, fontSize: CGFloat = displayFontSize()) -> RenderMetrics? {
        guard let list = try? SwaTexEngine.displayList(for: latex, style: .display, color: .black, cache: .shared) else {
            return nil
        }
        return DisplayListRenderer.metrics(for: list, options: RenderOptions(fontSize: fontSize, padding: 0))
    }

    /// Total row height (without row gap) for a standalone display formula, or nil on parse failure.
    static func displayHeight(_ latex: String, fontSize: CGFloat = displayFontSize()) -> CGFloat? {
        guard let metrics = displayMetrics(latex, fontSize: fontSize) else { return nil }
        return ceil(metrics.height) + blockPadding.top + blockPadding.bottom
    }

    /// Builds a dynamic-color `NSTextAttachment` for an inline formula, or nil on parse failure.
    static func inlineAttachment(_ latex: String, font: PlatformFont, color: PlatformColor) -> NSTextAttachment? {
        makeAttachment(latex, style: .text, fontSize: inlineFontSize(for: font), color: color, sidePad: inlineSidePad)
    }

    /// Builds a dynamic-color `NSTextAttachment` for a display formula rendered inside a text view
    /// (such as a Markdown preview or an opened step box), or nil on parse failure.
    static func displayAttachment(_ latex: String, fontSize: CGFloat = displayFontSize(), color: PlatformColor = Theme.t1) -> NSTextAttachment? {
        makeAttachment(latex, style: .display, fontSize: fontSize, color: color, sidePad: 0)
    }

    private static func makeAttachment(_ latex: String, style: MathStyle, fontSize: CGFloat, color: PlatformColor,
                                       sidePad: CGFloat) -> NSTextAttachment? {
        guard let list = try? SwaTexEngine.displayList(for: latex, style: style, color: .black, cache: .shared) else {
            return nil
        }
        let metrics = DisplayListRenderer.metrics(for: list, options: RenderOptions(fontSize: fontSize, padding: 0))
        return MathTextAttachment(latex: latex, style: style, fontSize: fontSize, color: color, metrics: metrics, sidePad: sidePad)
    }

    #if os(macOS)
    static func swaColor(_ color: NSColor, appearance: NSAppearance? = nil) -> SwaTex.Color? {
        var resolved: NSColor?
        (appearance ?? NSAppearance.currentDrawing()).performAsCurrentDrawingAppearance {
            resolved = color.usingColorSpace(.sRGB)
        }
        guard let resolved else { return nil }
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        resolved.getRed(&r, green: &g, blue: &b, alpha: &a)
        guard a > 0.001 else { return nil }
        return SwaTex.Color(r: Float(r), g: Float(g), b: Float(b), a: Float(a))
    }
    #else
    static func swaColor(_ color: UIColor, traits: UITraitCollection = .current) -> SwaTex.Color? {
        let resolved = color.resolvedColor(with: traits)
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let srgb = resolved.cgColor.converted(to: space, intent: .defaultIntent, options: nil),
              let c = srgb.components, c.count >= 4, c[3] > 0.001 else { return nil }
        return SwaTex.Color(r: Float(c[0]), g: Float(c[1]), b: Float(c[2]), a: Float(c[3]))
    }
    #endif
}

/// Inline/embedded math attachment that resolves dynamic dark/light text color at draw time, aligns
/// its typographic baseline with surrounding text, and scales down only if an unusually wide
/// inline formula would otherwise overflow the line fragment.
final class MathTextAttachment: NSTextAttachment, @unchecked Sendable {
    private let latex: String
    private let style: MathStyle
    private let fontSize: CGFloat
    private let color: PlatformColor
    private let metrics: RenderMetrics
    private let sidePad: CGFloat

    init(latex: String, style: MathStyle, fontSize: CGFloat, color: PlatformColor, metrics: RenderMetrics, sidePad: CGFloat) {
        self.latex = latex
        self.style = style
        self.fontSize = fontSize
        self.color = color
        self.metrics = metrics
        self.sidePad = sidePad
        super.init(data: nil, ofType: nil)

        let width = ceil(metrics.width) + sidePad * 2
        let height = ceil(metrics.height)
        bounds = CGRect(x: 0, y: -(metrics.height - metrics.baseline), width: width, height: height)

        #if os(macOS)
        let capturedLatex = latex
        let capturedStyle = style
        let capturedSize = fontSize
        let capturedColor = color
        let capturedHeight = metrics.height
        let capturedPad = sidePad
        // NSImage drawingHandler runs at draw time under the view's current NSAppearance, so one
        // attributed string draws vector-crisp in both dark and light mode.
        image = NSImage(size: NSSize(width: width, height: height), flipped: true) { rect in
            guard let ctx = NSGraphicsContext.current?.cgContext,
                  let swa = MathRenderer.swaColor(capturedColor),
                  let list = try? SwaTexEngine.displayList(for: capturedLatex, style: capturedStyle, color: swa, cache: .shared) else {
                return false
            }
            ctx.saveGState()
            defer { ctx.restoreGState() }
            let scaleX = width > 0 ? rect.width / width : 1
            let scaleY = height > 0 ? rect.height / height : 1
            ctx.translateBy(x: rect.minX, y: rect.minY)
            ctx.scaleBy(x: scaleX, y: scaleY)
            ctx.translateBy(x: capturedPad, y: capturedHeight)
            ctx.scaleBy(x: 1, y: -1)
            DisplayListRenderer.draw(list, in: ctx, options: RenderOptions(fontSize: capturedSize, padding: 0))
            return true
        }
        #endif
    }

    required init?(coder: NSCoder) { fatalError() }

    override func attachmentBounds(for textContainer: NSTextContainer?, proposedLineFragment lineFrag: CGRect,
                                   glyphPosition position: CGPoint, characterIndex charIndex: Int) -> CGRect {
        let naturalWidth = ceil(metrics.width) + sidePad * 2
        let naturalHeight = ceil(metrics.height)
        let descent = metrics.height - metrics.baseline
        if lineFrag.width > 60, naturalWidth > lineFrag.width {
            let scale = lineFrag.width / naturalWidth
            return CGRect(x: 0, y: -descent * scale, width: lineFrag.width, height: naturalHeight * scale)
        }
        return CGRect(x: 0, y: -descent, width: naturalWidth, height: naturalHeight)
    }

    #if !os(macOS)
    override func image(forBounds imageBounds: CGRect, textContainer: NSTextContainer?, characterIndex charIndex: Int) -> UIImage? {
        // TextSelection's invisible overlay sets clear text color so it never double-draws over the row.
        if let storage = textContainer?.layoutManager?.textStorage, charIndex < storage.length,
           let fg = storage.attribute(.foregroundColor, at: charIndex, effectiveRange: nil) as? UIColor,
           fg.cgColor.alpha < 0.001 {
            return nil
        }
        let traits = UITraitCollection.current
        guard let swa = MathRenderer.swaColor(color, traits: traits) else { return nil }
        let scale = max(1, traits.displayScale == 0 ? 3 : traits.displayScale)
        let key = MathImageCache.Key(latex: latex, style: style, fontSize: fontSize, sidePad: sidePad, color: swa, scale: scale)
        if let cached = MathImageCache.shared.image(for: key) { return cached }
        guard let list = try? SwaTexEngine.displayList(for: latex, style: style, color: swa, cache: .shared) else { return nil }
        let width = ceil(metrics.width) + sidePad * 2
        let height = ceil(metrics.height)
        let pxW = max(1, Int((width * scale).rounded(.up)))
        let pxH = max(1, Int((height * scale).rounded(.up)))
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(data: nil, width: pxW, height: pxH, bitsPerComponent: 8, bytesPerRow: 0,
                                  space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        ctx.scaleBy(x: scale, y: scale)
        ctx.setAllowsAntialiasing(true)
        ctx.setShouldAntialias(true)
        ctx.translateBy(x: sidePad, y: 0)
        DisplayListRenderer.draw(list, in: ctx, options: RenderOptions(fontSize: fontSize, padding: 0))
        guard let cg = ctx.makeImage() else { return nil }
        let rendered = UIImage(cgImage: cg, scale: scale, orientation: .up)
        MathImageCache.shared.store(rendered, for: key)
        return rendered
    }
    #endif
}

#if !os(macOS)
/// Bounded, thread-safe bitmap cache for inline math attachments on iOS (safe from `CATiledLayer`).
private final class MathImageCache: @unchecked Sendable {
    static let shared = MathImageCache()
    private let cache = NSCache<NSString, UIImage>()

    struct Key {
        var latex: String
        var style: MathStyle
        var fontSize: CGFloat
        var sidePad: CGFloat
        var color: SwaTex.Color
        var scale: CGFloat

        var nsKey: NSString {
            let s = style == .display ? "d" : "t"
            let r = Int((color.r * 255).rounded())
            let g = Int((color.g * 255).rounded())
            let b = Int((color.b * 255).rounded())
            let a = Int((color.a * 255).rounded())
            return "\(s)|\(fontSize)|\(sidePad)|\(r),\(g),\(b),\(a)|\(scale)|\(latex)" as NSString
        }
    }

    private init() {
        cache.countLimit = 256
    }

    func image(for key: Key) -> UIImage? { cache.object(forKey: key.nsKey) }
    func store(_ image: UIImage, for key: Key) { cache.setObject(image, forKey: key.nsKey) }
}
#endif
