import CoreGraphics
import Foundation

/// A simple SVG picture drawn in its colors: what a project's logo needs, where the platform has
/// no SVG reader of its own (the phone's ImageIO has none; the Mac's AppKit reads SVG itself). It
/// draws the shapes logos are made of (paths, rectangles, circles, ellipses, lines, polygons) in
/// document order, filled and stroked in flat colors, with their groups' colors and transforms;
/// gradients are drawn black, and text, images, clips and masks left out. The result is a picture
/// for `LogoMark` to make its mark from.
enum SVGMark {
    /// The picture drawn `size` pixels on its longer side; nil when the text is not SVG or holds
    /// no shape.
    static func render(_ data: Data, size: Int = 256) -> CGImage? {
        guard let text = String(data: data, encoding: .utf8) else { return nil }
        let tags = Tag.all(in: text)
        guard let root = tags.first(where: { $0.name == "svg" && !$0.closing }) else { return nil }
        let box = viewBox(root.attributes)
            ?? CGRect(x: 0, y: 0, width: number(root.attributes["width"]) ?? 0, height: number(root.attributes["height"]) ?? 0)
        guard box.width > 0, box.height > 0 else { return nil }
        let scale = CGFloat(size) / max(box.width, box.height)
        let width = max(1, Int((box.width * scale).rounded())), height = max(1, Int((box.height * scale).rounded()))
        guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return nil }
        // SVG's y runs down; the bitmap's runs up.
        context.translateBy(x: 0, y: CGFloat(height))
        context.scaleBy(x: scale, y: -scale)
        context.translateBy(x: -box.minX, y: -box.minY)

        var styles = [Style()]
        // Inside definitions (gradients, clips, masks, symbols): nothing there is drawn in place.
        var hidden = 0
        var drew = false
        for tag in tags {
            if tag.closing {
                if Self.definitions.contains(tag.name) {
                    hidden = max(0, hidden - 1)
                } else if hidden == 0, Self.containers.contains(tag.name), styles.count > 1 {
                    styles.removeLast()
                }
                continue
            }
            if Self.definitions.contains(tag.name) {
                if !tag.selfClosing { hidden += 1 }
                continue
            }
            guard hidden == 0 else { continue }
            let style = styles[styles.count - 1].applying(tag.attributes)
            if Self.containers.contains(tag.name) {
                if !tag.selfClosing { styles.append(style) }
                continue
            }
            guard let shape = shape(tag), !shape.isEmpty else { continue }
            if draw(shape, style, in: context) { drew = true }
        }
        return drew ? context.makeImage() : nil
    }

    private static let containers: Set<String> = ["svg", "g", "a"]
    private static let definitions: Set<String> = ["defs", "clipPath", "mask", "symbol", "pattern", "marker", "linearGradient",
                                                   "radialGradient", "filter", "title", "desc", "metadata", "style", "text"]

    /// Draws one shape; whether anything was drawn.
    private static func draw(_ shape: CGPath, _ style: Style, in context: CGContext) -> Bool {
        context.saveGState()
        defer { context.restoreGState() }
        context.concatenate(style.transform)
        var drew = false
        if let fill = style.fill, style.fillOpacity * style.opacity > 0 {
            context.addPath(shape)
            context.setFillColor(fill.copy(alpha: fill.alpha * style.fillOpacity * style.opacity) ?? fill)
            context.fillPath(using: style.evenOdd ? .evenOdd : .winding)
            drew = true
        }
        if let stroke = style.stroke, style.strokeWidth > 0, style.strokeOpacity * style.opacity > 0 {
            context.addPath(shape)
            context.setStrokeColor(stroke.copy(alpha: stroke.alpha * style.strokeOpacity * style.opacity) ?? stroke)
            context.setLineWidth(style.strokeWidth)
            context.setLineCap(style.cap)
            context.setLineJoin(style.join)
            context.strokePath()
            drew = true
        }
        return drew
    }

    private static func shape(_ tag: Tag) -> CGPath? {
        let a = tag.attributes
        func value(_ key: String) -> CGFloat { number(a[key]) ?? 0 }
        switch tag.name {
        case "path":
            return a["d"].map(VectorPath.parse)
        case "rect":
            let rect = CGRect(x: value("x"), y: value("y"), width: value("width"), height: value("height"))
            guard rect.width > 0, rect.height > 0 else { return nil }
            let rx = number(a["rx"]) ?? number(a["ry"]) ?? 0, ry = number(a["ry"]) ?? rx
            return CGPath(roundedRect: rect, cornerWidth: min(rx, rect.width / 2), cornerHeight: min(ry, rect.height / 2), transform: nil)
        case "circle", "ellipse":
            let rx = number(a["r"]) ?? value("rx"), ry = number(a["r"]) ?? value("ry")
            guard rx > 0, ry > 0 else { return nil }
            return CGPath(ellipseIn: CGRect(x: value("cx") - rx, y: value("cy") - ry, width: rx * 2, height: ry * 2), transform: nil)
        case "line":
            let path = CGMutablePath()
            path.move(to: CGPoint(x: value("x1"), y: value("y1")))
            path.addLine(to: CGPoint(x: value("x2"), y: value("y2")))
            return path
        case "polygon", "polyline":
            let values = numbers(a["points"] ?? "")
            let points = stride(from: 0, to: values.count - 1, by: 2).map { CGPoint(x: values[$0], y: values[$0 + 1]) }
            guard points.count > 1 else { return nil }
            let path = CGMutablePath()
            path.addLines(between: points)
            if tag.name == "polygon" { path.closeSubpath() }
            return path
        default:
            return nil
        }
    }

    private static func viewBox(_ attributes: [String: String]) -> CGRect? {
        let values = numbers(attributes["viewBox"] ?? "")
        return values.count == 4 ? CGRect(x: values[0], y: values[1], width: values[2], height: values[3]) : nil
    }

    /// A length as written, without its unit.
    static func number(_ text: String?) -> CGFloat? {
        guard let text = text?.trimmingCharacters(in: .whitespaces) else { return nil }
        let digits = text.prefix { $0.isNumber || $0 == "." || $0 == "-" || $0 == "+" || $0 == "e" || $0 == "E" }
        return Double(digits).map { CGFloat($0) }
    }

    static func numbers(_ text: String) -> [CGFloat] {
        text.split(whereSeparator: { $0 == " " || $0 == "," || $0.isNewline || $0 == "\t" }).compactMap { Double($0).map { CGFloat($0) } }
    }
}

/// What a shape is drawn with: its own attributes over its groups'.
private struct Style {
    /// SVG fills black unless told otherwise, and strokes nothing.
    var fill: CGColor? = CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 1)
    var stroke: CGColor?
    var strokeWidth: CGFloat = 1
    var fillOpacity: CGFloat = 1
    var strokeOpacity: CGFloat = 1
    var opacity: CGFloat = 1
    var evenOdd = false
    var cap = CGLineCap.butt
    var join = CGLineJoin.miter
    var transform = CGAffineTransform.identity

    func applying(_ attributes: [String: String]) -> Style {
        var next = self
        var values = attributes
        for declaration in (attributes["style"] ?? "").split(separator: ";") {
            let parts = declaration.split(separator: ":", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
            if parts.count == 2 { values[parts[0]] = parts[1] }
        }
        if let fill = values["fill"] { next.fill = Self.color(fill) }
        if let stroke = values["stroke"] { next.stroke = Self.color(stroke) }
        if let width = SVGMark.number(values["stroke-width"]) { next.strokeWidth = width }
        if let value = SVGMark.number(values["fill-opacity"]) { next.fillOpacity = value }
        if let value = SVGMark.number(values["stroke-opacity"]) { next.strokeOpacity = value }
        // A group's opacity carries to what is in it, shape by shape: near enough for a logo.
        if let value = SVGMark.number(values["opacity"]) { next.opacity = opacity * value }
        if let rule = values["fill-rule"] ?? values["clip-rule"] { next.evenOdd = rule == "evenodd" }
        switch values["stroke-linecap"] {
        case "round": next.cap = .round
        case "square": next.cap = .square
        case "butt": next.cap = .butt
        default: break
        }
        switch values["stroke-linejoin"] {
        case "round": next.join = .round
        case "bevel": next.join = .bevel
        case "miter": next.join = .miter
        default: break
        }
        if let transform = values["transform"] { next.transform = Self.transform(transform).concatenating(self.transform) }
        return next
    }

    /// A flat color; nothing is nil, and a gradient, a pattern or an unlisted name black.
    private static func color(_ text: String) -> CGColor? {
        let value = text.trimmingCharacters(in: .whitespaces).lowercased()
        func rgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor { CGColor(srgbRed: r, green: g, blue: b, alpha: a) }
        switch value {
        case "none", "transparent": return nil
        case "white": return rgb(1, 1, 1)
        case "red": return rgb(1, 0, 0)
        case "green": return rgb(0, 0.5, 0)
        case "blue": return rgb(0, 0, 1)
        case "gray", "grey": return rgb(0.5, 0.5, 0.5)
        default: break
        }
        if value.hasPrefix("#") {
            var hex = String(value.dropFirst())
            if hex.count == 3 || hex.count == 4 { hex = hex.map { "\($0)\($0)" }.joined() }
            guard hex.count == 6 || hex.count == 8, let bits = UInt64(hex, radix: 16) else { return rgb(0, 0, 0) }
            let channels = hex.count == 8 ? [bits >> 24, bits >> 16, bits >> 8, bits] : [bits >> 16, bits >> 8, bits, 255]
            let c = channels.map { CGFloat($0 & 0xFF) / 255 }
            return rgb(c[0], c[1], c[2], c[3])
        }
        if value.hasPrefix("rgb") {
            let inside = value.drop { $0 != "(" }.dropFirst().prefix { $0 != ")" }
            let parts = inside.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
            let c = parts.prefix(3).map { part in CGFloat(part.hasSuffix("%") ? (Double(part.dropLast()) ?? 0) / 100 : (Double(part) ?? 0) / 255) }
            guard c.count == 3 else { return rgb(0, 0, 0) }
            return rgb(c[0], c[1], c[2], parts.count > 3 ? CGFloat(Double(parts[3]) ?? 1) : 1)
        }
        return rgb(0, 0, 0)
    }

    /// `matrix`, `translate`, `scale`, `rotate`, `skewX` and `skewY`; the last written applies first.
    private static func transform(_ text: String) -> CGAffineTransform {
        var result = CGAffineTransform.identity
        var rest = text[...]
        while let open = rest.firstIndex(of: "("), let close = rest[open...].firstIndex(of: ")") {
            let name = rest[..<open].trimmingCharacters(in: CharacterSet(charactersIn: " ,\n\t"))
            let v = SVGMark.numbers(String(rest[rest.index(after: open)..<close]))
            func at(_ index: Int, _ fallback: CGFloat) -> CGFloat { index < v.count ? v[index] : fallback }
            var step = CGAffineTransform.identity
            switch name {
            case "matrix" where v.count == 6: step = CGAffineTransform(a: v[0], b: v[1], c: v[2], d: v[3], tx: v[4], ty: v[5])
            case "translate": step = CGAffineTransform(translationX: at(0, 0), y: at(1, 0))
            case "scale": step = CGAffineTransform(scaleX: at(0, 1), y: at(1, at(0, 1)))
            case "rotate":
                let angle = at(0, 0) * .pi / 180, cx = at(1, 0), cy = at(2, 0)
                step = CGAffineTransform(translationX: cx, y: cy).rotated(by: angle).translatedBy(x: -cx, y: -cy)
            case "skewX": step = CGAffineTransform(a: 1, b: 0, c: tan(at(0, 0) * .pi / 180), d: 1, tx: 0, ty: 0)
            case "skewY": step = CGAffineTransform(a: 1, b: tan(at(0, 0) * .pi / 180), c: 0, d: 1, tx: 0, ty: 0)
            default: break
            }
            result = step.concatenating(result)
            rest = rest[rest.index(after: close)...]
        }
        return result
    }
}

/// A tag of the document, in order: its name, its attributes, and whether it opens, closes or
/// stands alone.
private struct Tag {
    var name: String
    var attributes: [String: String]
    var closing: Bool
    var selfClosing: Bool

    static func all(in text: String) -> [Tag] {
        var tags: [Tag] = []
        var rest = text[...]
        while let start = rest.firstIndex(of: "<") {
            let after = rest[rest.index(after: start)...]
            // Comments are passed over whole, declarations and CDATA with them.
            if after.hasPrefix("!--") {
                guard let end = after.range(of: "-->") else { break }
                rest = after[end.upperBound...]
                continue
            }
            guard let end = after.firstIndex(of: ">") else { break }
            let body = after[..<end]
            rest = after[after.index(after: end)...]
            guard let first = body.first, first != "!", first != "?" else { continue }
            let closing = first == "/"
            let inner = closing ? body.dropFirst() : body
            let name = String(inner.prefix { !$0.isWhitespace && $0 != "/" })
            tags.append(Tag(name: name, attributes: closing ? [:] : attributes(inner.dropFirst(name.count)), closing: closing,
                            selfClosing: inner.hasSuffix("/")))
        }
        return tags
    }

    private static func attributes(_ text: Substring) -> [String: String] {
        var result: [String: String] = [:]
        var rest = text
        while let equals = rest.firstIndex(of: "=") {
            let key = rest[..<equals].split(whereSeparator: { $0.isWhitespace }).last.map(String.init) ?? ""
            var value = rest[rest.index(after: equals)...].drop { $0.isWhitespace }
            guard let quote = value.first, quote == "\"" || quote == "'" else { break }
            value = value.dropFirst()
            guard let close = value.firstIndex(of: quote) else { break }
            result[key] = String(value[..<close])
            rest = value[value.index(after: close)...]
        }
        return result
    }
}
