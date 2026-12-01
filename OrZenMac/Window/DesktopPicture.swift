import AppKit
import ImageIO

/// A small copy of a screen's desktop picture as the system shows it: the light or dark image of
/// a picture that follows the appearance, filling the screen or fitted into it. Read off the main
/// thread ahead of time, since reading the picture takes 40–160 ms.
@MainActor
final class DesktopPicture {
    struct Snapshot {
        let url: URL
        let dark: Bool
        let image: CGImage
        let scaling: NSImageScaling
        let clips: Bool
        let fill: NSColor

        /// Where the picture lies on a screen of this frame, in the same coordinates.
        func rect(on screen: CGRect) -> CGRect {
            let size = CGSize(width: image.width, height: image.height)
            guard size.width > 0, size.height > 0, scaling != .scaleAxesIndependently else { return screen }
            let fit = min(screen.width / size.width, screen.height / size.height)
            let cover = max(screen.width / size.width, screen.height / size.height)
            let scale = clips && scaling == .scaleProportionallyUpOrDown ? cover : fit
            let width = size.width * scale, height = size.height * scale
            return CGRect(x: screen.midX - width / 2, y: screen.midY - height / 2, width: width, height: height)
        }
    }

    private(set) var snapshot: Snapshot?
    private var loading: (url: URL, dark: Bool)?
    /// A picture was read.
    var onLoad: (() -> Void)?

    /// The picture the screen shows now, if it is the one already read.
    func current(for screen: NSScreen) -> Snapshot? {
        guard let snapshot, snapshot.url == NSWorkspace.shared.desktopImageURL(for: screen), snapshot.dark == Self.dark else { return nil }
        return snapshot
    }

    func load(for screen: NSScreen) {
        guard let url = NSWorkspace.shared.desktopImageURL(for: screen) else { return }
        let dark = Self.dark
        if let snapshot, snapshot.url == url, snapshot.dark == dark { return }
        if let loading, loading.url == url, loading.dark == dark { return }
        let options = NSWorkspace.shared.desktopImageOptions(for: screen) ?? [:]
        let scaling = (options[.imageScaling] as? NSNumber).flatMap { NSImageScaling(rawValue: $0.uintValue) } ?? .scaleProportionallyUpOrDown
        let clips = (options[.allowClipping] as? NSNumber)?.boolValue ?? true
        let fill = options[.fillColor] as? NSColor ?? .black
        loading = (url, dark)
        DispatchQueue.global(qos: .utility).async {
            let read = Read(image: Self.read(url, dark: dark))
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    self.loading = nil
                    guard let image = read.image else { return }
                    self.snapshot = Snapshot(url: url, dark: dark, image: image, scaling: scaling, clips: clips, fill: fill)
                    self.onLoad?()
                }
            }
        }
    }

    private struct Read: @unchecked Sendable { let image: CGImage? }

    /// The system's appearance, which picks the image of a picture that follows it; the app's
    /// own appearance is always dark.
    private static var dark: Bool { UserDefaults.standard.string(forKey: "AppleInterfaceStyle") == "Dark" }

    /// Heavily blurred once shown, so a 1024-pixel copy is enough.
    nonisolated private static func read(_ url: URL, dark: Bool) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        var index = CGImageSourceGetPrimaryImageIndex(source)
        // A picture that follows the appearance names its light and dark images ("l" and "d").
        if let metadata = CGImageSourceCopyMetadataAtIndex(source, 0, nil),
           let tag = CGImageMetadataCopyTagWithPath(metadata, nil, "apple_desktop:apr" as CFString),
           let text = CGImageMetadataTagCopyValue(tag) as? String, let data = Data(base64Encoded: text),
           let names = (try? PropertyListSerialization.propertyList(from: data, format: nil)) as? [String: Any],
           let chosen = names[dark ? "d" : "l"] as? Int, chosen < CGImageSourceGetCount(source) {
            index = chosen
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: 1024,
            kCGImageSourceCreateThumbnailWithTransform: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, index, options as CFDictionary)
    }
}
