import AppKit
import ImageIO

/// The strip's pictures: squares cut from the middle, read from the files `ImageStore` keeps. Its own
/// copies are up to 1600 pixels, some megabytes each, and a strip holding those grew by that much
/// with every picture gone past.
@MainActor
enum Thumbnails {
    private nonisolated static let side = 96
    private static let cache: NSCache<NSString, NSImage> = {
        let cache = NSCache<NSString, NSImage>()
        cache.countLimit = 600
        return cache
    }()

    private static func key(_ item: MediaItem) -> String { item.kind == .image ? item.id : item.posterKey }

    static func kept(_ item: MediaItem) -> NSImage? { cache.object(forKey: key(item) as NSString) }

    static func load(_ item: MediaItem, context: MediaContext) async -> NSImage? {
        let key = key(item), store = ImageStore.shared
        var square: CGImage?
        if let here = store.image(key)?.cgImage(forProposedRect: nil, context: nil, hints: nil) {
            square = await Task.detached(priority: .userInitiated) { cut(here) }.value
        } else {
            let fetch = item.kind == .image ? context.bytes(item) : context.poster(item)
            guard let file = try? await store.file(key, fetch: fetch) else { return nil }
            square = await read(file)
            // One left unreadable is fetched once more, as the store does.
            if square == nil, let file = try? await store.download(key, fetch: fetch) { square = await read(file) }
        }
        guard let square else { return nil }
        let picture = NSImage(cgImage: square, size: CGSize(width: ThumbnailStrip.tile, height: ThumbnailStrip.tile))
        cache.setObject(picture, forKey: key as NSString)
        return picture
    }

    private static func read(_ file: URL) async -> CGImage? {
        await Task.detached(priority: .userInitiated) { () -> CGImage? in
            guard let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
                  let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let width = properties[kCGImagePropertyPixelWidth] as? CGFloat, let height = properties[kCGImagePropertyPixelHeight] as? CGFloat,
                  let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                    kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: CGFloat(side) * min(8, max(width, height) / max(1, min(width, height)))
                  ] as CFDictionary) else {
                return NSImage(contentsOf: file)?.cgImage(forProposedRect: nil, context: nil, hints: nil).flatMap(cut)
            }
            return cut(image)
        }.value
    }

    private nonisolated static func cut(_ image: CGImage) -> CGImage? {
        guard let space = CGColorSpace(name: CGColorSpace.displayP3),
              let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.interpolationQuality = .high
        let box = CGRect(x: 0, y: 0, width: side, height: side)
        context.draw(image, in: MediaMetrics.filling(CGSize(width: image.width, height: image.height), in: box))
        return context.makeImage()
    }
}
