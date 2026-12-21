#if os(macOS)
import AppKit
#else
import UIKit
#endif
import ImageIO
import OrZenKit
import UniformTypeIdentifiers
import WebKit

/// A diagram's SVG (`Diagrams`) drawn into a PNG with a transparent background. WebKit draws it as
/// an image, not a page: an SVG in an `<img>` runs no script, follows no link and loads nothing, and
/// the page's own scripts are off. One hidden web view draws one diagram at a time, off the main
/// thread's work but for handing it over; each picture is drawn once and kept (`ImageStore`).
/// On the Mac a web view's snapshot is opaque whatever the page's background (macOS 27, 2026-12-17;
/// only a private setting turns that off), so it is drawn on black and on white and the transparency
/// worked out from the two; on the phone a view that is not opaque snapshots transparent.
@MainActor
enum DiagramPicture {
    /// The whole picture, for the media viewer, is as fine as the screen as far as these allow;
    /// a row draws tiles (`DiagramMetrics.tile`), each as fine as the screen whatever the size.
    private static let mostPixels: CGFloat = 16_000_000
    private static let longestSide: CGFloat = 8192
    private static let timeout: Duration = .seconds(15)
    private static var queue: Task<Void, Never>?
    private static var drawn = 0
    /// The diagram the page shows now: a row's tiles come one after another, on one page load.
    private static var page: String?

    /// The whole diagram as PNG.
    static func png(svg: String, id: String, size: CGSize) async -> Data? {
        guard DiagramLimits.fits(size) else { return nil }
        let scale = min(screenScale, (mostPixels / (size.width * size.height)).squareRoot(), longestSide / max(size.width, size.height))
        guard scale.isFinite, scale > 0 else { return nil }
        return await queued { await draw(svg, id: id, size: size, rect: CGRect(origin: .zero, size: size), scale: scale) }
    }

    /// The part `rect` (in the diagram's points) as PNG, as fine as the screen.
    static func tile(svg: String, id: String, size: CGSize, rect: CGRect) async -> Data? {
        guard DiagramLimits.fits(size) else { return nil }
        return await queued { await draw(svg, id: id, size: size, rect: rect, scale: screenScale) }
    }

    private static func queued(_ work: @escaping @MainActor () async -> Data?) async -> Data? {
        let previous = queue
        let task = Task { @MainActor () -> Data? in
            await previous?.value
            let data = await work()
            drawn += 1
            releaseLater(drawn)
            return data
        }
        queue = Task { _ = await task.value }
        return await task.value
    }

    /// The web view while it draws, let go a minute after the last diagram: it keeps its page.
    private static var web: WKWebView?
    private static var view: WKWebView {
        if let web { return web }
        let made = made()
        web = made
        return made
    }

    private static func releaseLater(_ last: Int) {
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(60))
            if drawn == last {
                web = nil
                page = nil
            }
        }
    }

    private static func made() -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        let web = WKWebView(frame: CGRect(x: 0, y: 0, width: 100, height: 100), configuration: configuration)
        web.navigationDelegate = loads
        #if os(iOS)
        web.isOpaque = false
        web.backgroundColor = .clear
        web.scrollView.backgroundColor = .clear
        #endif
        return web
    }
    private static let loads = Loads()

    /// The diagram on the page, loaded unless it already is.
    private static func show(_ svg: String, id: String, size: CGSize) async -> WKWebView? {
        guard DiagramLimits.fits(size) else { return nil }
        let web = view
        if page == id { return web }
        page = nil
        let sized = svg.replacingOccurrences(of: "width=\"100%\"", with: "width=\"\(size.width)\" height=\"\(size.height)\"", options: [], range: svg.range(of: ">").map { svg.startIndex..<$0.upperBound })
        let html = """
        <!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">\
        <style>html,body{margin:0;background:transparent}img{display:block;width:\(size.width)px;height:\(size.height)px}</style>\
        <img src="data:image/svg+xml;base64,\(Data(sized.utf8).base64EncodedString())">
        """
        web.frame = CGRect(origin: .zero, size: size)
        guard await loads.load(html, in: web, timeout: timeout),
              (try? await web.callAsyncJavaScript("const i = document.images[0]; await i.decode(); return i.naturalWidth > 0",
                                                  contentWorld: .defaultClient)) as? Bool == true else { return nil }
        page = id
        return web
    }

    /// A snapshot of part of the page comes with its edge pixels part transparent where the picture
    /// goes on (macOS 27, 2026-12-17), a faint line between tiles: a point more is taken all round
    /// and cut off again.
    private static func draw(_ svg: String, id: String, size: CGSize, rect: CGRect, scale: CGFloat) async -> Data? {
        guard let web = await show(svg, id: id, size: size) else { return nil }
        let taken = rect.insetBy(dx: -1, dy: -1).intersection(CGRect(origin: .zero, size: size))
        let snapshot = WKSnapshotConfiguration()
        snapshot.rect = taken
        snapshot.snapshotWidth = NSNumber(value: Double(taken.width * scale / screenScale))
        let kept = CGRect(x: ((rect.minX - taken.minX) * scale).rounded(), y: ((rect.minY - taken.minY) * scale).rounded(),
                          width: (rect.width * scale).rounded(), height: (rect.height * scale).rounded())
        #if os(macOS)
        _ = try? await web.callAsyncJavaScript("document.body.style.background = '#000'", contentWorld: .defaultClient)
        guard let black = try? await web.takeSnapshot(configuration: snapshot).cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
        _ = try? await web.callAsyncJavaScript("document.body.style.background = '#fff'", contentWorld: .defaultClient)
        guard let white = try? await web.takeSnapshot(configuration: snapshot).cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
        return await Task.detached(priority: .userInitiated) { Self.transparent(black: black, white: white)?.cropping(to: kept).flatMap(Self.encoded) }.value
        #else
        guard let image = try? await web.takeSnapshot(configuration: snapshot).cgImage else { return nil }
        return await Task.detached(priority: .userInitiated) { image.cropping(to: kept).flatMap(Self.encoded) }.value
        #endif
    }

    private static var screenScale: CGFloat {
        #if os(macOS)
        NSScreen.main?.backingScaleFactor ?? 2
        #else
        UIScreen.main.scale
        #endif
    }

    /// Over black a pixel shows its colour times its cover; over white that plus what it lets
    /// through: the cover is one less the difference, the colour (premultiplied) what black shows.
    private nonisolated static func transparent(black: CGImage, white: CGImage) -> CGImage? {
        let width = black.width, height = black.height
        guard white.width == width, white.height == height, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        func pixels(_ image: CGImage) -> CGContext? {
            guard let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return context
        }
        guard let over = pixels(black), let under = pixels(white), let dark = over.data, let light = under.data else { return nil }
        let b = dark.bindMemory(to: UInt8.self, capacity: width * height * 4)
        let w = light.bindMemory(to: UInt8.self, capacity: width * height * 4)
        for index in stride(from: 0, to: width * height * 4, by: 4) {
            let through = (Int(w[index]) - Int(b[index]) + Int(w[index + 1]) - Int(b[index + 1]) + Int(w[index + 2]) - Int(b[index + 2])) / 3
            let cover = UInt8(clamping: 255 - through)
            b[index] = min(b[index], cover)
            b[index + 1] = min(b[index + 1], cover)
            b[index + 2] = min(b[index + 2], cover)
            b[index + 3] = cover
        }
        return over.makeImage()
    }

    private nonisolated static func encoded(_ image: CGImage) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, nil)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }

    /// The one page load at a time: it finishes, fails or runs out of time. Nothing else may load.
    private final class Loads: NSObject, WKNavigationDelegate {
        private var waiter: CheckedContinuation<Bool, Never>?
        private var loading = 0

        func load(_ html: String, in web: WKWebView, timeout: Duration) async -> Bool {
            finish(false)
            loading += 1
            let this = loading
            return await withCheckedContinuation { waiter in
                self.waiter = waiter
                web.loadHTMLString(html, baseURL: nil)
                Task { @MainActor [weak self] in
                    try? await Task.sleep(for: timeout)
                    if self?.loading == this { self?.finish(false) }
                }
            }
        }

        private func finish(_ done: Bool) {
            waiter?.resume(returning: done)
            waiter = nil
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
        }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { finish(true) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(false) }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish(false) }
    }
}

extension Diagrams {
    /// The diagram's picture as PNG, in the theme of `dark`: laid out here, drawn by `DiagramPicture`.
    @MainActor
    static func picture(_ text: String, dark: Bool) async throws -> Data {
        let (svg, size) = try await laid(text, dark: dark)
        guard let data = await DiagramPicture.png(svg: svg, id: pictureKey(text, fontSize: DiagramMetrics.fontSize, dark: dark), size: size) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return data
    }

    /// One of the tiles a row shows (`DiagramMetrics.tiles`) as PNG.
    @MainActor
    static func tile(_ text: String, dark: Bool, index: Int) async throws -> Data {
        let (svg, size) = try await laid(text, dark: dark)
        let rects = DiagramMetrics.tiles(size)
        guard rects.indices.contains(index),
              let data = await DiagramPicture.tile(svg: svg, id: pictureKey(text, fontSize: DiagramMetrics.fontSize, dark: dark), size: size, rect: rects[index]) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return data
    }

    static func tileKey(_ text: String, dark: Bool, index: Int) -> String {
        "\(pictureKey(text, fontSize: DiagramMetrics.fontSize, dark: dark))|tile \(index)"
    }

    @MainActor
    private static func laid(_ text: String, dark: Bool) async throws -> (svg: String, size: CGSize) {
        let fontSize = DiagramMetrics.fontSize
        let laid = await Task.detached(priority: .userInitiated) { () -> (svg: String, size: CGSize)? in
            guard let size = shared.size(text, fontSize: fontSize), let svg = shared.svg(text, fontSize: fontSize, dark: dark) else { return nil }
            return (svg, size)
        }.value
        guard let laid else { throw CocoaError(.fileReadCorruptFile) }
        return laid
    }
}
