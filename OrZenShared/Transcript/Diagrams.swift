#if os(macOS)
import AppKit
#else
import UIKit
#endif
import CoreText
import CryptoKit
import JavaScriptCore

/// Mermaid diagrams laid out without a web page: Mermaid 13.0.0 (`Mermaid/mermaid.min.js`, the npm
/// release of 2026-12-16) lays out and writes the SVG with no DOM, so it runs here in JavaScriptCore,
/// which has no network and no page, and the transcript's background build knows each diagram's
/// size at once: its row is the right height before the picture is drawn (`DiagramPicture`).
/// Measured on 2026-12-17 with 13.0.0 on this project's Mac: loading the script and its diagram types
/// takes 50–100 ms once; a diagram takes 4–8 ms, a 120-node flowchart 48 ms, again only microseconds.
/// Text is measured here with the system font, as the picture draws it, so labels fit their boxes.
/// What Mermaid cannot read (`size` nil) shows as the code it is.
final class Diagrams: @unchecked Sendable {
    static let shared = Diagrams()
    /// Part of every picture's key: a new Mermaid or theme draws them all again.
    static let edition = "m13.0.0-6"
    /// Longer than this, a diagram is left as code rather than hold up a build (Mermaid's own limit is 50 000).
    private static let longest = 30_000

    private let lock = NSLock()
    private var context: JSContext?
    private var unusable = false
    private var sizes: [String: CGSize] = [:]
    private var svgs: [String: String] = [:]
    private var svgOrder: [String] = []
    private var fonts: [String: CTFont] = [:]
    private var lastUse = 0
    private static let keptSVGs = 48

    /// The size Mermaid lays the diagram out at, in points; nil when it is not a diagram it can draw.
    /// Kept in a file too, so a diagram seen before costs no script, also when a conversation opens
    /// on the main thread.
    func size(_ text: String, fontSize: CGFloat) -> CGSize? {
        let id = Self.id(text, fontSize: fontSize)
        if let known = lock.withLock({ sizes[id] }) ?? Self.stored(id) {
            lock.withLock { sizes[id] = known }
            return known == .zero ? nil : known
        }
        let found: (size: CGSize, worked: Bool) = lock.withLock {
            if let known = sizes[id] { return (known, false) }
            let svg = draw(text, fontSize: fontSize, dark: false)
            // Without the script nothing is known about the diagram: not kept, to try again next launch.
            guard !unusable else { return (.zero, false) }
            let size = svg.flatMap(Self.viewBox) ?? .zero
            sizes[id] = size
            if let svg { keep(svg, "\(id)|light") }
            return (size, true)
        }
        if found.worked { Self.store(found.size, id) }
        return found.size == .zero ? nil : found.size
    }

    /// The diagram as SVG in the light or the dark theme, its size `size(_:fontSize:)`'s.
    func svg(_ text: String, fontSize: CGFloat, dark: Bool) -> String? {
        let key = "\(Self.id(text, fontSize: fontSize))|\(dark ? "dark" : "light")"
        return lock.withLock {
            if let known = svgs[key] { return known }
            guard let svg = draw(text, fontSize: fontSize, dark: dark) else { return nil }
            keep(svg, key)
            return svg
        }
    }

    static func id(_ text: String, fontSize: CGFloat) -> String {
        SHA256.hash(data: Data(text.utf8)).prefix(16).map { String(format: "%02x", $0) }.joined() + "|\(fontSize)"
    }

    static func pictureKey(_ text: String, fontSize: CGFloat, dark: Bool) -> String {
        "diagram|\(edition)|\(dark ? "dark" : "light")|\(id(text, fontSize: fontSize))"
    }

    /// Sizes by diagram, in the caches the system may clear: then they are worked out again.
    private static let folder: URL = {
        let folder = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(Bundle.main.bundleIdentifier ?? "OrZen", isDirectory: true)
            .appendingPathComponent("OrZen Diagrams \(edition)", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }()

    private static func file(_ id: String) -> URL { folder.appendingPathComponent(id.replacingOccurrences(of: "|", with: "-")) }

    private static func stored(_ id: String) -> CGSize? {
        guard let text = try? String(contentsOf: file(id), encoding: .utf8) else { return nil }
        let numbers = text.split(separator: " ").compactMap { Double($0) }
        return numbers.count == 2 ? CGSize(width: numbers[0], height: numbers[1]) : nil
    }

    private static func store(_ size: CGSize, _ id: String) {
        try? "\(size.width) \(size.height)".write(to: file(id), atomically: true, encoding: .utf8)
    }

    private func keep(_ svg: String, _ key: String) {
        svgs[key] = svg
        svgOrder.append(key)
        while svgOrder.count > Self.keptSVGs { svgs[svgOrder.removeFirst()] = nil }
    }

    private static func viewBox(_ svg: String) -> CGSize? {
        guard let start = svg.range(of: "viewBox=\"") else { return nil }
        let numbers = svg[start.upperBound...].prefix { $0 != "\"" }.split(separator: " ").compactMap { Double($0) }
        guard numbers.count == 4, numbers[2] > 0, numbers[3] > 0 else { return nil }
        return CGSize(width: ceil(numbers[2]), height: ceil(numbers[3]))
    }

    // MARK: Mermaid, under the lock

    private func draw(_ text: String, fontSize: CGFloat, dark: Bool) -> String? {
        guard text.utf16.count <= Self.longest, let context = loaded() else { return nil }
        lastUse += 1
        releaseLater(lastUse)
        let draw = context.objectForKeyedSubscript("orzenDraw")
        let result = draw?.call(withArguments: [text, dark, Double(fontSize), dark ? Self.ground.dark : Self.ground.light])
        guard let result, result.isString, let svg = result.toString(), svg.hasPrefix("<svg") else { return nil }
        return svg
    }

    private func loaded() -> JSContext? {
        if let context { return context }
        guard !unusable, let url = Bundle.main.url(forResource: "mermaid.min", withExtension: "js"),
              let script = try? String(contentsOf: url, encoding: .utf8), let context = JSContext() else {
            unusable = true
            return nil
        }
        context.exceptionHandler = { _, _ in }
        let width: @convention(block) (String, Double, Double, Int) -> Double = { [unowned self] text, size, weight, style in
            self.width(text, size: size, weight: weight, style: style)
        }
        let metrics: @convention(block) (Double) -> [Double] = { [unowned self] size in
            let font = self.font(size: size, weight: 400, style: 0)
            return [Double(CTFontGetAscent(font)), Double(CTFontGetDescent(font))]
        }
        context.setObject(width, forKeyedSubscript: "orzenWidth" as NSString)
        context.setObject(metrics, forKeyedSubscript: "orzenMetrics" as NSString)
        // JavaScriptCore has no timers; Mermaid's synchronous render does not wait on them.
        context.evaluateScript("globalThis.setTimeout = f => { Promise.resolve().then(f); return 0 }; globalThis.clearTimeout = () => {};")
        context.evaluateScript(script)
        context.evaluateScript(Self.setUp)
        guard context.objectForKeyedSubscript("orzenReady")?.toBool() == true else {
            unusable = true
            return nil
        }
        self.context = context
        return context
    }

    /// The code block's colour as it shows, measured from screenshots (2026-12-17): on the Mac's
    /// glass, and on the phone's plain background.
    #if os(macOS)
    private static let ground = (dark: "#18181a", light: "#d3d3d4")
    #else
    private static let ground = (dark: "#0d0d0d", light: "#f6f6f6")
    #endif

    /// Mermaid's measurer (13.0.0: `width(text, font, style)` and `metrics(font)`, style bits Bold 1,
    /// Italic 2, Mono 4, Sub 8, Sup 16), its diagram types and themes loaded for `renderSync`, and the
    /// app's look: the system font and no shadows. The background is the code block's colour, not
    /// transparent: 13.0.0 picks label text black or white from it, and reads transparent as black,
    /// which left the light look's edge labels white on light grey. A sequence diagram's note over
    /// two lifelines is as wide as they are apart however long its text (13.0.0), so its words wrap;
    /// the dark theme's gantt shades the days left out white.
    private static let setUp = """
    (() => {
      const weight = w => typeof w === 'number' ? w : (String(w) === 'bold' ? 700 : (parseInt(w, 10) || 400));
      const measurer = {
        id: 'orzen-coretext',
        width: (text, font, style) => orzenWidth(String(text), font.size, weight(font.weight), style | 0),
        metrics: font => { const m = orzenMetrics(font.size); return { ascent: m[0], descent: m[1], lineHeight: m[0] + m[1] } },
      };
      mermaid.initialize({ measurer, securityLevel: 'strict', startOnLoad: false });
      const types = mermaid.getRegisteredDiagramsMetadata().map(d => d.id).filter(id => id !== 'error' && id !== '---');
      mermaid.preload({ types, themes: ['default', 'dark'] }).then(() => { globalThis.orzenReady = true }, () => {});
      globalThis.orzenDraw = (text, dark, size, ground) => {
        try {
          return mermaid.renderSync(text, { config: { theme: dark ? 'dark' : 'default', sequence: { wrap: true }, themeVariables: {
            fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif', fontSize: size + 'px',
            background: ground, dropShadow: 'none', ...(dark ? { excludeBkgColor: '#2a2a2e' } : {}),
          } } }).svg;
        } catch (e) { return null; }
      };
    })();
    """

    private func width(_ text: String, size: Double, weight: Double, style: Int) -> Double {
        let font = font(size: style & (8 | 16) != 0 ? size / 1.2 : size, weight: weight, style: style)
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: [.font: font]))
        return CTLineGetTypographicBounds(line, nil, nil, nil)
    }

    private func font(size: Double, weight: Double, style: Int) -> CTFont {
        let bold = weight >= 600 || style & 1 != 0, italic = style & 2 != 0, mono = style & 4 != 0
        let key = "\(size)|\(bold)|\(italic)|\(mono)"
        if let font = fonts[key] { return font }
        let base: PlatformFont = mono ? .monospacedSystemFont(ofSize: size, weight: bold ? .bold : .regular)
                                      : .systemFont(ofSize: size, weight: bold ? .bold : .regular)
        var font = base as CTFont
        if italic, let slanted = CTFontCreateCopyWithSymbolicTraits(font, size, nil, .traitItalic, .traitItalic) { font = slanted }
        fonts[key] = font
        return font
    }

    /// The script and what it made are let go a minute after the last diagram, back when the next comes.
    private func releaseLater(_ use: Int) {
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 60) { [weak self] in
            guard let self else { return }
            self.lock.withLock {
                guard self.lastUse == use else { return }
                self.context = nil
                self.svgs = [:]
                self.svgOrder = []
            }
        }
    }
}
