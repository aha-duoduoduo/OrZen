#if os(macOS)
import AppKit
#endif
import CoreGraphics
import Foundation
import ImageIO

/// A project's logo made into a one-color mark, as the app's own symbols are: its shape as a mask,
/// trimmed to it, and the size to draw it at. A logo with a see-through edge is its shape, white
/// parts of a logo that is not white left out as holes; an app icon's plate is dropped for the
/// glyph on it, or keeps a glyph too slight to stand alone as holes. Dense shapes are drawn a
/// little smaller than light ones, so all look one size beside the folder symbol.
struct LogoMark: @unchecked Sendable, Equatable {
    let mask: CGImage
    let size: CGSize

    private static let canvas = 128

    /// The same mark as kept, not another made from the same picture.
    static func == (a: LogoMark, b: LogoMark) -> Bool { a.mask === b.mask }

    init(mask: CGImage, size: CGSize) {
        self.mask = mask
        self.size = size
    }

    /// A mark kept as a PNG of its mask.
    init?(png: Data, size: CGSize) {
        guard let source = CGImageSourceCreateWithData(png as CFData, nil), let mask = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return nil }
        self.init(mask: mask, size: size)
    }

    var png: Data? {
        let data = CFDataCreateMutable(nil, 0)!
        guard let destination = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, mask, nil)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }

    /// The mark as a template image, for SwiftUI to tint as it tints symbols.
    var template: PlatformImage {
        #if os(macOS)
        let image = NSImage(size: size, flipped: true) { rect in
            draw(centeredIn: rect, color: .black)
            return true
        }
        image.isTemplate = true
        return image
        #else
        PlatformImage.drawn(size) { rect in draw(centeredIn: rect, color: .black) }.withRenderingMode(.alwaysTemplate)
        #endif
    }

    /// Draws the mark in one color, centered in a box of a view whose origin is its top left;
    /// `scale` draws it larger, beside larger text.
    func draw(centeredIn box: CGRect, color: PlatformColor, scale: CGFloat = 1) {
        guard let context = Drawing.context else { return }
        let width = size.width * scale, height = size.height * scale
        let rect = CGRect(x: (box.midX - width / 2).rounded(), y: (box.midY - height / 2).rounded(), width: width, height: height)
        context.saveGState()
        // A mask is drawn the right way up in a space that is not flipped.
        context.translateBy(x: 0, y: rect.maxY + rect.minY)
        context.scaleBy(x: 1, y: -1)
        context.clip(to: rect, mask: mask)
        context.setFillColor(color.cgColor)
        context.fill(rect)
        context.restoreGState()
    }

    /// Nil when the picture makes no clear mark: unreadable, a wide wordmark, a speck, or a solid
    /// block with nothing through it.
    static func make(_ data: Data) -> LogoMark? { try? judge(data).get() }

    /// Why a picture makes no mark, in words for the agent that drew it (`set_project_icon`).
    struct Refusal: Error, Sendable {
        let reason: String
    }

    /// The mark, or why the picture makes none.
    static func judge(_ data: Data) -> Result<LogoMark, Refusal> {
        func refuse(_ reason: String) -> Result<LogoMark, Refusal> { .failure(Refusal(reason: reason)) }
        // AppKit reads more kinds of pictures than ImageIO alone, a project's SVG among them.
        #if os(macOS)
        guard let source = NSImage(data: data), source.size.width > 0, source.size.height > 0 else { return refuse("it could not be read as a picture") }
        let width = source.size.width, height = source.size.height
        #else
        // ImageIO reads no SVG; a logo is often one, drawn here.
        let read = CGImageSourceCreateWithData(data as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
        guard let image = read ?? SVGMark.render(data), image.width > 0, image.height > 0 else { return refuse("it could not be read as a picture") }
        let width = Double(image.width), height = Double(image.height)
        #endif
        let n = canvas
        guard let context = CGContext(data: nil, width: n, height: n, bitsPerComponent: 8, bytesPerRow: n * 4,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { return refuse("it could not be drawn") }
        let scale = min(Double(n) / width, Double(n) / height)
        let drawn = CGSize(width: width * scale, height: height * scale)
        let frame = CGRect(x: (Double(n) - drawn.width) / 2, y: (Double(n) - drawn.height) / 2, width: drawn.width, height: drawn.height)
        #if os(macOS)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: false)
        source.draw(in: frame)
        NSGraphicsContext.restoreGraphicsState()
        #else
        context.interpolationQuality = .high
        context.draw(image, in: frame)
        #endif
        guard let data = context.data?.assumingMemoryBound(to: UInt8.self) else { return refuse("it could not be drawn") }
        let picture = Pixels(data: data, n: n)

        var alpha = [Double](repeating: 0, count: n * n)
        var lightSum = 0.0, opaque = 0
        for i in 0..<(n * n) {
            alpha[i] = picture.alpha(i)
            guard alpha[i] > 0.5 else { continue }
            lightSum += picture.lightness(i)
            opaque += 1
        }
        let white = opaque > 0 && lightSum / Double(opaque) > 0.8
        var mask = alpha
        if !white {
            for i in 0..<(n * n) where alpha[i] > 0.5 { mask[i] = alpha[i] * (1 - smooth(0.88, 0.97, picture.whiteness(i))) }
        }
        let plate = Bounds(alpha, n)
        guard !plate.isEmpty else { return refuse("nothing in it is drawn") }
        // A plate whose glyph is not taken says why, should it be left a solid block.
        var plateFailure: String?
        if plate.coverage > 0.68, plate.aspect < 1.35 {
            switch glyph(picture, alpha: alpha, plate: plate) {
            case .success(let glyph): mask = glyph
            case .failure(let refusal): plateFailure = refusal.reason
            }
        }

        let shape = Bounds(mask, n)
        guard !shape.isEmpty else { return refuse("nothing in it is drawn") }
        guard shape.aspect <= 2.2 else { return refuse("its shape is more than 2.2 times as long one way as the other") }
        guard max(shape.width, shape.height) >= n / 4 else { return refuse("its shape takes up less than a quarter of the picture") }
        for i in 0..<(n * n) { mask[i] = smooth(0.3, 0.7, mask[i]) }
        // A solid block says nothing; one a gap or holes run through still does.
        let insetX = shape.width * 18 / 100, insetY = shape.height * 18 / 100
        var clear = 0, inside = 0
        for y in (shape.minY + insetY)...max(shape.minY + insetY, shape.maxY - insetY) {
            for x in (shape.minX + insetX)...max(shape.minX + insetX, shape.maxX - insetX) {
                inside += 1
                if mask[y * n + x] < 0.3 { clear += 1 }
            }
        }
        if shape.coverage > 0.72, Double(clear) < 0.03 * Double(max(1, inside)) {
            return refuse(plateFailure.map { "it is a plate filling most of the picture, and \($0), so it would be a solid block" }
                ?? "it is a solid block with no gaps or holes, which says nothing at 14 points")
        }

        var bytes = [UInt8](repeating: 0, count: shape.width * shape.height)
        for y in 0..<shape.height {
            for x in 0..<shape.width {
                bytes[y * shape.width + x] = UInt8(min(255, max(0, mask[(shape.minY + y) * n + shape.minX + x] * 255)))
            }
        }
        guard let provider = CGDataProvider(data: Data(bytes) as CFData),
              let cg = CGImage(width: shape.width, height: shape.height, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: shape.width,
                               space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
                               provider: provider, decode: nil, shouldInterpolate: true, intent: .defaultIntent)
        else { return refuse("it could not be drawn") }
        let side = 13.5 - 2.5 * min(1, max(0, (shape.coverage - 0.3) / 0.4))
        let size = shape.width >= shape.height
            ? CGSize(width: side, height: side * Double(shape.height) / Double(shape.width))
            : CGSize(width: side * Double(shape.width) / Double(shape.height), height: side)
        return .success(LogoMark(mask: cg, size: size))
    }

    /// The glyph on a plate, or nil when it has none: the pixels on the other side of the split
    /// that best parts the plate's lightnesses (Otsu's) from most of its edge, without the parts
    /// that reach the edge (a rim, shading) or specks beside them, different enough in color, and
    /// neither a speck nor most of the plate.
    private static func glyph(_ picture: Pixels, alpha: [Double], plate: Bounds) -> Result<[Double], Refusal> {
        let n = picture.n
        var values: [Double] = []
        plate.forEach { x, y in if alpha[y * n + x] > 0.8 { values.append(picture.lightness(y * n + x)) } }
        let split = otsu(values)
        let band = max(2, plate.width / 10)
        var above = 0, below = 0
        plate.forEach { x, y in
            guard alpha[y * n + x] > 0.8, plate.near(x, y, within: band) else { return }
            if picture.lightness(y * n + x) > split { above += 1 } else { below += 1 }
        }
        let light = below > above
        var glyph = [Double](repeating: 0, count: n * n)
        plate.forEach { x, y in
            let i = y * n + x
            guard alpha[i] > 0.05 else { return }
            let side = smooth(split - 0.05, split + 0.05, picture.lightness(i))
            glyph[i] = alpha[i] * (light ? side : 1 - side)
        }
        // The parts that stay, and the soft edge around them.
        let parts = Self.parts(glyph, n).filter { part in !part.contains { plate.near($0 % n, $0 / n, within: band) } }
        let largest = parts.map(\.count).max() ?? 0
        var kept = [Bool](repeating: false, count: n * n)
        let pieces = parts.filter { $0.count * 10 >= largest }
        for part in pieces { for i in part { kept[i] = true } }
        for i in 0..<(n * n) where !kept[i] {
            let x = i % n, y = i / n
            let beside = [(1, 0), (-1, 0), (0, 1), (0, -1)].contains { dx, dy in
                let nx = x + dx, ny = y + dy
                return nx >= 0 && ny >= 0 && nx < n && ny < n && kept[ny * n + nx]
            }
            if !beside || glyph[i] > 0.5 { glyph[i] = 0 }
        }
        var glyphColor = [0.0, 0.0, 0.0], plateColor = [0.0, 0.0, 0.0], glyphCount = 0.0, plateCount = 0.0
        plate.forEach { x, y in
            let i = y * n + x
            guard alpha[i] > 0.8 else { return }
            let color = picture.color(i)
            if glyph[i] > 0.5 {
                for c in 0..<3 { glyphColor[c] += color[c] }
                glyphCount += 1
            } else {
                for c in 0..<3 { plateColor[c] += color[c] }
                plateCount += 1
            }
        }
        guard glyphCount > 0, plateCount > 0 else {
            return .failure(Refusal(reason: "the shapes on it come within a tenth of its width of its edge, where they are taken for its rim and left out"))
        }
        let contrast = (0..<3).map { glyphColor[$0] / glyphCount - plateColor[$0] / plateCount }.reduce(0) { $0 + $1 * $1 }.squareRoot()
        let share = glyphCount / (glyphCount + plateCount)
        guard contrast > 0.35 else { return .failure(Refusal(reason: "the shapes on it are too close to its color to stand out")) }
        guard share > 0.02, share < 0.6 else { return .failure(Refusal(reason: share <= 0.02 ? "the shapes on it are too small" : "the shapes on it cover most of it")) }
        // Covering or spanning little of the plate, the glyph is too slight alone: the plate
        // keeps it, as holes. A drawing in lines, in one piece across most of the plate, stands
        // alone however little it covers; a face's few features do not.
        let mark = Bounds(glyph, n)
        let span = Double(max(mark.width, mark.height)) / Double(max(plate.width, plate.height))
        if (share < 0.08 && !(pieces.count == 1 && span >= 0.55)) || span < 0.45 {
            for i in 0..<(n * n) { glyph[i] = alpha[i] * (1 - smooth(0.3, 0.7, glyph[i])) }
        }
        return .success(glyph)
    }

    /// The groups of touching pixels more than half there.
    private static func parts(_ mask: [Double], _ n: Int) -> [[Int]] {
        var seen = [Bool](repeating: false, count: n * n)
        var parts: [[Int]] = []
        for start in 0..<(n * n) where mask[start] > 0.5 && !seen[start] {
            var stack = [start], part: [Int] = []
            seen[start] = true
            while let i = stack.popLast() {
                part.append(i)
                let x = i % n, y = i / n
                for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                    let nx = x + dx, ny = y + dy
                    guard nx >= 0, ny >= 0, nx < n, ny < n else { continue }
                    let j = ny * n + nx
                    if !seen[j] && mask[j] > 0.5 {
                        seen[j] = true
                        stack.append(j)
                    }
                }
            }
            parts.append(part)
        }
        return parts
    }

    /// The lightness that best parts the values in two (Otsu's method).
    private static func otsu(_ values: [Double]) -> Double {
        var histogram = [Double](repeating: 0, count: 64)
        for value in values { histogram[min(63, max(0, Int(value * 63.999)))] += 1 }
        let total = Double(values.count)
        let sum = histogram.enumerated().reduce(0) { $0 + Double($1.offset) * $1.element }
        var best = 0.0, split = 32, weight = 0.0, partial = 0.0
        for i in 0..<64 {
            weight += histogram[i]
            guard weight > 0, total - weight > 0 else { continue }
            partial += Double(i) * histogram[i]
            let below = partial / weight, above = (sum - partial) / (total - weight)
            let between = weight * (total - weight) * (below - above) * (below - above)
            if between > best {
                best = between
                split = i
            }
        }
        return (Double(split) + 0.5) / 64
    }

    private static func smooth(_ low: Double, _ high: Double, _ x: Double) -> Double {
        let t = min(1, max(0, (x - low) / (high - low)))
        return t * t * (3 - 2 * t)
    }
}

/// A rendered picture's pixels, premultiplied, read as plain color.
private struct Pixels {
    let data: UnsafeMutablePointer<UInt8>
    let n: Int

    func alpha(_ i: Int) -> Double { Double(data[i * 4 + 3]) / 255 }

    func color(_ i: Int) -> [Double] {
        let a = max(1, Double(data[i * 4 + 3]))
        return [Double(data[i * 4]) / a, Double(data[i * 4 + 1]) / a, Double(data[i * 4 + 2]) / a]
    }

    func lightness(_ i: Int) -> Double {
        let c = color(i)
        return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    }

    /// How near white: the darkest channel.
    func whiteness(_ i: Int) -> Double { color(i).min() ?? 0 }
}

/// The box of what is more than faintly there, and how much of the box it fills.
private struct Bounds {
    var minX = Int.max, minY = Int.max, maxX = -1, maxY = -1
    var coverage = 0.0

    init(_ mask: [Double], _ n: Int) {
        for y in 0..<n {
            for x in 0..<n where mask[y * n + x] > 0.15 {
                minX = min(minX, x)
                maxX = max(maxX, x)
                minY = min(minY, y)
                maxY = max(maxY, y)
            }
        }
        guard !isEmpty else { return }
        var total = 0.0
        forEach { x, y in total += mask[y * n + x] }
        coverage = total / Double(width * height)
    }

    var isEmpty: Bool { maxX < minX }
    var width: Int { maxX - minX + 1 }
    var height: Int { maxY - minY + 1 }
    var aspect: Double { Double(max(width, height)) / Double(min(width, height)) }

    func near(_ x: Int, _ y: Int, within distance: Int) -> Bool {
        x - minX < distance || maxX - x < distance || y - minY < distance || maxY - y < distance
    }

    func forEach(_ body: (Int, Int) -> Void) {
        for y in minY...maxY { for x in minX...maxX { body(x, y) } }
    }
}
