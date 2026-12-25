#if os(macOS)
import AppKit
#else
import UIKit
#endif
import CryptoKit
import ImageIO
import OrZenKit

/// Pictures the transcript shows, by key: attachments sent with messages, and what replies show
/// (a web address, or a file on the Host's machine). Each is fetched once, into a folder of the
/// caches, and what stays in memory is a copy small enough for a row, read back from the file once
/// it has gone: the least recently shown go first past 256 MB, and most of them when memory is
/// short. NSCache dropped pictures on screen once full, and a row only found out on its next
/// reload, so they flashed with every change to the conversation. A failed one is tried again after 30 seconds; a size is
/// readable from any thread, since the background layout measures image rows by it.
final class ImageStore: @unchecked Sendable {
    static let shared = ImageStore()

    private enum State { case loading, loaded, failed(Date) }

    private let lock = NSLock()
    private var states: [String: State] = [:]
    private var sizes: [String: CGSize] = [:]
    private var notes: [String: Double] = [:]
    private var inks: [String: Double] = [:]
    private var waiting: [String: [@MainActor () -> Void]] = [:]
    private var small: [String: (image: PlatformImage, cost: Int, used: UInt64)] = [:]
    private var smallCost = 0
    private var tileCost = 0
    private var uses: UInt64 = 0
    private static let smallLimit = 256 << 20
    /// Diagram tiles (`DiagramTiles`) hold their pictures while near the screen; past this the least
    /// recently shown of the rest go, read back from their files if scrolled to again. Under the
    /// 256 MB of everything, tiles of 4 MB each filled it on one pass down a conversation with a
    /// diagram every ten turns, 165 MB above whole diagrams (scale-check, 2026-12-17).
    private static let tileLimit = 64 << 20
    private static func isTile(_ key: String) -> Bool { key.hasPrefix("diagram|") && key.contains("|tile ") }
    private let pressure = DispatchSource.makeMemoryPressureSource(eventMask: [.warning, .critical], queue: .global(qos: .utility))

    private init() {
        pressure.setEventHandler { [weak self] in self?.lock.withLock { self?.trim(to: Self.smallLimit / 4) } }
        pressure.activate()
    }

    /// A diagram is read finer: a wide one is shown large and scrolled sideways, and its words must stay sharp.
    private static func rowPixels(_ key: String) -> CGFloat { key.hasPrefix("diagram|") ? 4096 : 1600 }
    private static let retryAfter: TimeInterval = 30

    static func attachmentKey(host: String, id: String) -> String { "attachment|\(host)|\(id)" }
    static func imageKey(scope: String, source: String, shownBy item: String? = nil) -> String {
        item.map { "image|\(scope)|\($0)|\(source)" } ?? "image|\(scope)|\(source)"
    }

    /// The image's size in points once it has arrived; `nil` while it loads, `.zero` if it failed.
    func size(_ key: String) -> CGSize? {
        lock.withLock {
            if case .failed = states[key] { return .zero }
            return sizes[key]
        }
    }

    /// Not here to show yet, and not failed a moment ago: what a view showing it waits for, also
    /// when someone else's fetch is already on its way.
    func awaited(_ key: String) -> Bool {
        lock.withLock {
            switch states[key] {
            case nil, .loading: true
            case .failed(let at): Date().timeIntervalSince(at) >= Self.retryAfter
            case .loaded: small[key] == nil
            }
        }
    }

    /// Never asked for, gone from memory, or failed long enough ago to try again: what showing it
    /// should ask for.
    func needsFetch(_ key: String) -> Bool {
        lock.withLock {
            switch states[key] {
            case nil: true
            case .failed(let at): Date().timeIntervalSince(at) >= Self.retryAfter
            case .loading: false
            case .loaded: small[key] == nil
            }
        }
    }

    func image(_ key: String) -> PlatformImage? { lock.withLock { shown(key) } }

    /// A diagram is drawn for one look: the dark one, which the media viewer uses, needs a dark
    /// ground in the light look's lists and none in the dark.
    func underlay(_ key: String, onDark dark: Bool) -> PlatformColor? {
        if key.hasPrefix("diagram|") { return dark ? nil : PlatformColor(white: 0.12, alpha: 1) }
        guard let ink = lock.withLock({ inks[key] }) else { return nil }
        if dark, ink < 0.4 { return PlatformColor(white: 0.96, alpha: 1) }
        if !dark, ink > 0.6 { return PlatformColor(white: 0.12, alpha: 1) }
        return nil
    }

    /// What a row with a new key already shows under its old one: a turn's end gives what its
    /// answer showed a copy on the Host, and the picture should not go away for that.
    func inherit(_ key: String, from earlier: String) {
        lock.withLock {
            guard states[key] == nil, case .loaded = states[earlier], let size = sizes[earlier] else { return }
            states[key] = .loaded
            sizes[key] = size
            inks[key] = inks[earlier]
            if let earlier = small[earlier] { keep(earlier.image, key, cost: earlier.cost) }
        }
    }

    private func shown(_ key: String) -> PlatformImage? {
        guard let entry = small[key] else { return nil }
        uses += 1
        small[key]?.used = uses
        return entry.image
    }

    private func keep(_ image: PlatformImage, _ key: String, cost: Int) {
        uses += 1
        let change = cost - (small[key]?.cost ?? 0)
        smallCost += change
        small[key] = (image, cost, uses)
        if Self.isTile(key) {
            tileCost += change
            trim(tiles: true, to: Self.tileLimit)
        }
        trim(to: Self.smallLimit)
    }

    private func trim(tiles: Bool = false, to limit: Int) {
        guard (tiles ? tileCost : smallCost) > limit else { return }
        for (key, entry) in small.sorted(by: { $0.value.used < $1.value.used }) where (tiles ? tileCost : smallCost) > limit {
            let tile = Self.isTile(key)
            guard !tiles || tile else { continue }
            small[key] = nil
            smallCost -= entry.cost
            if tile { tileCost -= entry.cost }
        }
    }

    func note(_ key: String) -> Double? {
        if let known = lock.withLock({ notes[key] }) { return known }
        guard let text = try? String(contentsOf: Self.noteFile(key), encoding: .utf8), let value = Double(text) else { return nil }
        lock.withLock { notes[key] = value }
        return value
    }

    func setNote(_ value: Double, for key: String) {
        lock.withLock { notes[key] = value }
        try? String(value).write(to: Self.noteFile(key), atomically: true, encoding: .utf8)
    }

    /// Fetches the image once; `done` runs on the main thread when it has arrived or failed, at
    /// once if it already has.
    @MainActor
    func request(_ key: String, fetch: @escaping @MainActor () async throws -> Data, done: @escaping @MainActor () -> Void) {
        enum Next { case here, waits, fetch }
        let next: Next = lock.withLock {
            switch states[key] {
            case .loaded where small[key] != nil: return .here
            case .failed(let at) where Date().timeIntervalSince(at) < Self.retryAfter: return .here
            case .loading:
                waiting[key, default: []].append(done)
                return .waits
            case nil, .failed, .loaded:
                states[key] = .loading
                waiting[key] = [done]
                return .fetch
            }
        }
        switch next {
        case .here:
            if size(key) != nil { done() }
            return
        case .waits:
            return
        case .fetch:
            break
        }
        Task { @MainActor in
            let file = Self.file(key)
            let most = Self.rowPixels(key)
            var decoded = await Self.decode(file, most: most)
            if decoded == nil, (try? await download(key, fetch: fetch)) != nil {
                decoded = await Self.decode(file, most: most)
            }
            let callbacks: [@MainActor () -> Void] = lock.withLock {
                if let decoded {
                    states[key] = .loaded
                    sizes[key] = decoded.size
                    inks[key] = decoded.ink
                    keep(decoded.image.value, key, cost: decoded.cost)
                } else {
                    states[key] = .failed(Date())
                }
                return waiting.removeValue(forKey: key) ?? []
            }
            for callback in callbacks { callback() }
        }
    }

    @MainActor
    func file(_ key: String, fetch: @escaping @MainActor () async throws -> Data) async throws -> URL {
        let file = Self.file(key)
        if FileManager.default.fileExists(atPath: file.path) { return file }
        return try await download(key, fetch: fetch)
    }

    @MainActor private var downloads: [String: Task<URL, any Error>] = [:]

    /// Fetched again whatever is there; whoever asks meanwhile waits for the same fetch.
    @MainActor @discardableResult
    func download(_ key: String, fetch: @escaping @MainActor () async throws -> Data) async throws -> URL {
        if let running = downloads[key] { return try await running.value }
        let file = Self.file(key)
        let task = Task { @MainActor in
            defer { downloads[key] = nil }
            let data = try await fetch()
            try await Task.detached(priority: .userInitiated) { try data.write(to: file, options: .atomic) }.value
            return file
        }
        downloads[key] = task
        return try await task.value
    }

    /// Attachments and what is made from them never change, so they stay between launches, in a
    /// folder cut back when it grows. What a path or address holds now lasts until the app quits.
    private static let lasting: URL = folder("OrZen Media")
    /// The last run's folder is moved aside the first time this run needs one, so clearing it at
    /// launch never takes a picture this run has just fetched.
    private static let thisRun: URL = {
        let now = place("OrZen Media Now")
        try? FileManager.default.moveItem(at: now, to: earlier.appendingPathComponent(UUID().uuidString, isDirectory: true))
        return folder("OrZen Media Now")
    }()
    private static let earlier: URL = folder("OrZen Media Earlier")
    private static let lastingLimit = 2 << 30

    private static func place(_ name: String) -> URL {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(Bundle.main.bundleIdentifier ?? "OrZen", isDirectory: true)
            .appendingPathComponent(name, isDirectory: true)
    }

    private static func folder(_ name: String) -> URL {
        let folder = place(name)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    private static func file(_ key: String) -> URL {
        let name = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        let lasts = key.hasPrefix("attachment|") || key.hasPrefix("poster|attachment|") || key.hasPrefix("diagram|")
        return (lasts ? lasting : thisRun).appendingPathComponent(name)
    }

    private static func noteFile(_ key: String) -> URL { file(key).appendingPathExtension("note") }

    static func tidy() {
        _ = thisRun
        Task.detached(priority: .background) {
            let files = FileManager.default
            for name in (try? files.contentsOfDirectory(atPath: earlier.path)) ?? [] {
                try? files.removeItem(at: earlier.appendingPathComponent(name))
            }
            let keys: Set<URLResourceKey> = [.contentAccessDateKey, .fileSizeKey]
            let found = (try? files.contentsOfDirectory(at: lasting, includingPropertiesForKeys: Array(keys))) ?? []
            let entries = found.compactMap { url in (try? url.resourceValues(forKeys: keys)).map { (url: url, used: $0.contentAccessDate ?? .distantPast, size: $0.fileSize ?? 0) } }
            var total = entries.reduce(0) { $0 + $1.size }
            for entry in entries.sorted(by: { $0.used < $1.used }) where total > lastingLimit {
                try? files.removeItem(at: entry.url)
                total -= entry.size
            }
        }
    }

    private struct Unchecked<Value>: @unchecked Sendable { let value: Value }

    @MainActor
    static func drawable(_ file: URL) async -> URL {
        #if os(iOS)
        await SVGPicture.png(of: file) ?? file
        #else
        file
        #endif
    }

    @MainActor
    private static func decode(_ file: URL, most: CGFloat) async -> (image: Unchecked<PlatformImage>, size: CGSize, ink: Double?, cost: Int)? {
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        let picture = await drawable(file)
        return await Task.detached(priority: .userInitiated) { read(picture, most: most) }.value
    }

    private nonisolated static func read(_ file: URL, most: CGFloat) -> (image: Unchecked<PlatformImage>, size: CGSize, ink: Double?, cost: Int)? {
        guard let source = CGImageSourceCreateWithURL(file as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              var width = properties[kCGImagePropertyPixelWidth] as? CGFloat, var height = properties[kCGImagePropertyPixelHeight] as? CGFloat,
              let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true, kCGImageSourceThumbnailMaxPixelSize: most
              ] as CFDictionary) else {
            guard let data = try? Data(contentsOf: file), let image = PlatformImage(data: data), image.size.width > 0 else { return nil }
            return (Unchecked(value: image), image.size, nil, Int(image.size.width * image.size.height * 16))
        }
        if let orientation = properties[kCGImagePropertyOrientation] as? Int, orientation >= 5 { swap(&width, &height) }
        #if os(macOS)
        let density = (properties[kCGImagePropertyDPIWidth] as? CGFloat).map { max(1, $0 / 72) } ?? 1
        let size = CGSize(width: width / density, height: height / density)
        return (Unchecked(value: NSImage(cgImage: thumbnail, size: size)), size, ink(thumbnail), thumbnail.bytesPerRow * thumbnail.height)
        #else
        return (Unchecked(value: UIImage(cgImage: thumbnail)), CGSize(width: width, height: height), ink(thumbnail), thumbnail.bytesPerRow * thumbnail.height)
        #endif
    }

    private nonisolated static func ink(_ image: CGImage) -> Double? {
        switch image.alphaInfo {
        case .none, .noneSkipFirst, .noneSkipLast: return nil
        default: break
        }
        let side = 32
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4, space: space,
                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
        guard let data = context.data else { return nil }
        let pixels = data.bindMemory(to: UInt8.self, capacity: side * side * 4)
        var cover = 0.0, light = 0.0
        for index in stride(from: 0, to: side * side * 4, by: 4) {
            cover += Double(pixels[index + 3])
            light += 0.2126 * Double(pixels[index]) + 0.7152 * Double(pixels[index + 1]) + 0.0722 * Double(pixels[index + 2])
        }
        guard cover > 0, cover < 0.97 * 255 * Double(side * side) else { return nil }
        return light / cover
    }
}

extension PlatformImage {
    var encodedPNG: Data? {
        #if os(macOS)
        guard let tiff = tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff) else { return nil }
        return bitmap.representation(using: .png, properties: [:])
        #else
        pngData()
        #endif
    }
}
