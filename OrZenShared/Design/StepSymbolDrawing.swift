import OrZenKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The steps' symbols drawn: as pictures in a line of text, on a layer, the translate mark.
extension StepSymbols {
    /// The symbol as a picture in the color given, sized for a line of the steps' text.
    static func image(_ name: String, color: PlatformColor, pointSize: CGFloat = Theme.metaSize) -> PlatformImage? {
        #if os(macOS)
        // The shape filled with the color, drawn anew for the appearance it is shown in. As a
        // palette color the system applied its transparency twice: the steps' gray of 60% white
        // came out at 36%, the actions' 52% at 27%.
        let configuration = NSImage.SymbolConfiguration(pointSize: pointSize, weight: .medium)
        guard let symbol = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(configuration) else { return nil }
        let image = NSImage(size: symbol.size, flipped: false) { rect in
            symbol.draw(in: rect)
            color.set()
            rect.fill(using: .sourceIn)
            return true
        }
        image.cacheMode = .never
        // A line's symbol stands on its baseline (`baseline`).
        image.alignmentRect = symbol.alignmentRect
        return image
        #else
        UIImage(systemName: name, withConfiguration: UIImage.SymbolConfiguration(pointSize: pointSize, weight: .medium))?
            .withTintColor(color, renderingMode: .alwaysOriginal)
        #endif
    }

    /// The translate mark: 文 and A in single lines, drawn in a 20-unit box, as quiet as the
    /// steps' symbols; the system's own is two speech bubbles.
    static func translatePath(side: CGFloat) -> CGPath {
        let k = side / 20
        func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * k, y: y * k) }
        let path = CGMutablePath()
        path.move(to: p(3, 4.5)); path.addLine(to: p(10, 4.5))
        path.move(to: p(6.5, 3)); path.addLine(to: p(6.5, 4.5))
        path.move(to: p(4.6, 4.5)); path.addCurve(to: p(8.7, 9.5), control1: p(5.2, 6.9), control2: p(6.7, 8.5))
        path.move(to: p(8.4, 4.5)); path.addCurve(to: p(3.8, 10.1), control1: p(7.8, 7.1), control2: p(6.2, 8.9))
        path.move(to: p(10.5, 17)); path.addLine(to: p(13.5, 9.5)); path.addLine(to: p(16.5, 17))
        path.move(to: p(11.6, 14.6)); path.addLine(to: p(15.4, 14.6))
        return path
    }

    /// A row's translate button: lit while the row shows its translation or waits for it, and
    /// what it does, read out and as its tip.
    static func translate(_ state: RowTranslate) -> (mark: PlatformImage, label: String) {
        (translate(color: state.on || state.waiting ? Theme.t1 : Theme.t3), state.on ? String(localized: "看原文") : String(localized: "翻译"))
    }

    /// The translate mark as a picture `side` points square.
    static func translate(color: PlatformColor, side: CGFloat = Theme.metaSize + 4) -> PlatformImage {
        func draw(_ context: CGContext, _ color: CGColor) {
            context.addPath(translatePath(side: side))
            context.setStrokeColor(color)
            context.setLineWidth(side * 0.085)
            context.setLineCap(.round)
            context.setLineJoin(.round)
            context.strokePath()
        }
        #if os(macOS)
        return NSImage(size: NSSize(width: side, height: side), flipped: true) { _ in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            draw(context, color.cgColor)
            return true
        }
        #else
        let format = UIGraphicsImageRendererFormat()
        return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { context in
            draw(context.cgContext, color.cgColor)
        }.withRenderingMode(.alwaysOriginal)
        #endif
    }

    /// The symbol inside a line of the steps' text, on the middle of the words' capitals: set on
    /// their baseline, where a symbol is drawn to sit beside words of its size, and lifted with
    /// them to the middle of the line. Centering its picture instead put some lower than others.
    static func inline(_ icon: StepIcon, color: PlatformColor) -> NSAttributedString {
        inline(name(icon), color: color)
    }

    static func inline(_ name: String, color: PlatformColor) -> NSAttributedString {
        guard let image = image(name, color: color) else { return NSAttributedString() }
        let attachment = NSTextAttachment()
        attachment.image = image
        attachment.bounds = CGRect(x: 0, y: -baseline(image), width: image.size.width, height: image.size.height)
        let mark = NSMutableAttributedString(attachment: attachment)
        mark.addAttributes(TextStyles.attributes(font: Theme.meta(), color: color, line: Theme.metaLine,
                                                 paragraph: TextStyles.paragraph(line: Theme.metaLine, wrap: .byTruncatingTail)),
                           range: NSRange(location: 0, length: mark.length))
        return mark
    }

    /// How far above the bottom of a symbol's picture its baseline is. The Mac's alignment box of
    /// a symbol stands on it, as tall as a capital.
    private static func baseline(_ image: PlatformImage) -> CGFloat {
        #if os(macOS)
        image.alignmentRect.minY
        #else
        image.baselineOffsetFromBottom ?? 0
        #endif
    }

    /// Shows the symbol on `layer`, centered on `bounds` at its own size, which may run a little
    /// past a narrow glyph's box: a wide symbol squeezed into it would read smaller than its
    /// neighbors in the line.
    static func show(_ name: String, color: PlatformColor, on layer: CALayer, bounds: CGRect, scale: CGFloat) {
        guard let image = image(name, color: color) else { layer.contents = nil; return }
        let size = image.size
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer.frame = CGRect(x: bounds.midX - size.width / 2, y: bounds.midY - size.height / 2, width: size.width, height: size.height)
        layer.contentsScale = scale
        #if os(macOS)
        layer.contents = image.layerContents(forContentsScale: scale)
        #else
        // A symbol has no bitmap of its own until it is drawn.
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        layer.contents = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(at: .zero) }.cgImage
        #endif
        CATransaction.commit()
    }
}
