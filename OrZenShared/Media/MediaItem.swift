import AVFoundation
import Foundation
import OrZenKit

struct MediaItem: Identifiable {
    enum Origin {
        case attachment(AttachmentRef)
        case source(String)
        case picture(PlatformImage)
        /// A Mermaid diagram's picture (`Diagrams`), drawn here from its text.
        case diagram(text: String, dark: Bool)
    }
    let id: String
    let kind: MediaKind
    let name: String
    let origin: Origin
    /// A web address that shows only once the user asked for it.
    var isWeb: Bool { if case .source(let source) = origin { Self.isWeb(source) } else { false } }

    static func isWeb(_ source: String) -> Bool {
        let scheme = URL(string: source)?.scheme?.lowercased()
        return scheme == "http" || scheme == "https"
    }

    static func key(_ ref: MediaRef, scope: String) -> String {
        if let attachment = ref.attachment { return ImageStore.attachmentKey(host: host(scope), id: attachment.id) }
        return ImageStore.imageKey(scope: scope, source: ref.source, shownBy: ref.shownBy)
    }

    static func key(_ detail: StepDetail, scope: String) -> String {
        if let attachment = detail.attachment { return ImageStore.attachmentKey(host: host(scope), id: attachment.id) }
        return ImageStore.imageKey(scope: scope, source: detail.text, shownBy: detail.shownBy)
    }

    private static func host(_ scope: String) -> String { scope.split(separator: "|", maxSplits: 1).first.map(String.init) ?? scope }

    init(_ ref: MediaRef, scope: String) {
        id = Self.key(ref, scope: scope)
        kind = ref.kind
        name = ref.name
        origin = ref.attachment.map { .attachment($0) } ?? .source(ref.source)
    }

    init(_ attachment: AttachmentRef, host: String) {
        id = ImageStore.attachmentKey(host: host, id: attachment.id)
        kind = MediaKind.of(attachment)
        name = attachment.name
        origin = .attachment(attachment)
    }

    init(_ detail: StepDetail, scope: String) {
        id = Self.key(detail, scope: scope)
        kind = detail.style == .audio ? .audio : .image
        name = detail.attachment?.name ?? (detail.text as NSString).lastPathComponent
        origin = detail.attachment.map { .attachment($0) } ?? .source(detail.text)
    }

    /// The viewer is dark whatever the app's appearance, so it shows a diagram's dark picture.
    init(diagram text: String, dark: Bool = true) {
        id = Diagrams.pictureKey(text, fontSize: DiagramMetrics.fontSize, dark: dark)
        kind = .image
        name = DiagramMetrics.language
        origin = .diagram(text: text, dark: dark)
    }

    init(pending picture: PlatformImage, id: String, name: String) {
        self.id = "pending|\(id)"
        kind = .image
        self.name = name
        origin = .picture(picture)
    }

    var fileName: String {
        switch origin {
        case .attachment(let attachment): attachment.name
        case .source(let source):
            MediaItem.isWeb(source) ? (URL(string: source)?.lastPathComponent ?? name) : (MediaContext.path(source) as NSString).lastPathComponent
        case .picture, .diagram: (name as NSString).pathExtension.isEmpty ? name + ".png" : name
        }
    }

    var isMarkdown: Bool { ["md", "markdown"].contains((fileName as NSString).pathExtension.lowercased()) }

    /// A copy of a file named as it should be, for what leaves the app; `nil` when it cannot be made.
    static func named(_ file: URL, as name: String) -> URL? {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("OrZen Media Out/\(UUID().uuidString)", isDirectory: true)
        let copy = folder.appendingPathComponent(name.isEmpty ? String(localized: "文件") : name)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try FileManager.default.copyItem(at: file, to: copy)
            return copy
        } catch {
            return nil
        }
    }

    var posterKey: String { "poster|\(id)" }
}

struct MediaGallery {
    var items: [MediaItem]
    var start: Int
    var remove: ((MediaItem) -> Void)?
    /// Looks through the rest of the conversation, handing over what is known so far: more each time,
    /// always at the ends. `settled` once nothing more is on its way, all found or the Host away.
    var more: ((_ found: @escaping @MainActor (_ items: [MediaItem], _ settled: Bool) -> Bool) -> Void)?
}

extension MediaGallery {
    static func of(_ rows: [TranscriptRow], host: String?, scope: String, webAllowed: Set<String>, opening item: MediaItem) -> MediaGallery {
        var items = Self.items(of: rows, host: host, scope: scope, webAllowed: webAllowed)
        if !items.contains(where: { $0.id == item.id }) { items.append(item) }
        return MediaGallery(items: items, start: items.firstIndex { $0.id == item.id } ?? 0)
    }

    static func items(of rows: [TranscriptRow], host: String?, scope: String, webAllowed: Set<String>) -> [MediaItem] {
        var items: [MediaItem] = []
        var seen = Set<String>()
        func add(_ item: MediaItem) {
            guard item.kind == .image || item.kind == .video || item.kind == .pdf, seen.insert(item.id).inserted else { return }
            items.append(item)
        }
        for row in rows {
            switch row.content {
            case .user(let message):
                if let host { message.attachments.forEach { add(MediaItem($0, host: host)) } }
            case .block(.media(let refs)):
                for ref in refs where !ref.isWeb || webAllowed.contains(MediaItem.key(ref, scope: scope)) { add(MediaItem(ref, scope: scope)) }
            case .detail(let detail) where detail.style == .image:
                add(MediaItem(detail, scope: scope))
            case .block(.diagram(let text, _)):
                add(MediaItem(diagram: text))
            default:
                break
            }
        }
        return items
    }
}

/// What is known of a conversation's media around the one opened, by the section showing it. Only the
/// unbroken run is given out: past a section still to be read, what comes later would push its way in
/// between what the viewer already shows.
struct MediaRun {
    var shown: [Int: [MediaItem]]
    var waiting: [Int]
    private let here: Int
    /// The section each is given out in: one shown again further up stays where it was first given.
    private var home: [String: Int]

    init(shown: [Int: [MediaItem]], here: Int, waiting: [Int], opening item: MediaItem) {
        (self.shown, self.here, self.waiting) = (shown, here, waiting)
        home = [item.id: here]
    }

    mutating func items() -> [MediaItem] {
        let low = waiting.filter { $0 < here }.max() ?? .min, high = waiting.filter { $0 > here }.min() ?? .max
        var items: [MediaItem] = []
        for start in shown.keys.sorted() where start > low && start < high {
            for item in shown[start]! {
                if home[item.id] == nil { home[item.id] = start }
                if home[item.id] == start { items.append(item) }
            }
        }
        return items
    }
}

@MainActor
struct MediaContext {
    let host: HostModel?
    let conversationId: String?

    func bytes(_ item: MediaItem) -> @MainActor () async throws -> Data {
        let host = self.host, conversation = conversationId, origin = item.origin
        return {
            switch origin {
            case .picture(let picture):
                return picture.encodedPNG ?? Data()
            case .diagram(let text, let dark):
                return try await Diagrams.picture(text, dark: dark)
            case .attachment(let attachment):
                guard let host else { throw CancellationError() }
                return try await host.attachment(attachment.id)
            case .source(let source):
                if MediaItem.isWeb(source), let url = URL(string: source) { return try await URLSession.shared.data(from: url).0 }
                if source.hasPrefix("data:"), let comma = source.firstIndex(of: ","),
                   let data = Data(base64Encoded: String(source[source.index(after: comma)...])) { return data }
                guard let host, let conversation else { throw CancellationError() }
                return try await host.file(Self.path(source), in: conversation)
            }
        }
    }

    nonisolated static func path(_ source: String) -> String {
        var path = source
        if path.hasPrefix("file://"), let url = URL(string: path) { path = url.path }
        return path.removingPercentEncoding ?? path
    }

    func playable(_ item: MediaItem) async throws -> AVURLAsset {
        guard let host else { throw CancellationError() }
        switch item.origin {
        case .picture, .diagram:
            throw CocoaError(.fileReadUnknown)
        case .attachment(let attachment):
            guard let asset = host.connection.asset(attachment: attachment.id) else { throw CocoaError(.fileReadUnknown) }
            return asset
        case .source(let source):
            if MediaItem.isWeb(source), let url = URL(string: source) { return AVURLAsset(url: url) }
            guard let conversationId else { throw CancellationError() }
            let kept = try await host.kept(Self.path(source), in: conversationId)
            guard let asset = host.connection.asset(attachment: kept.id) else { throw CocoaError(.fileReadUnknown) }
            return asset
        }
    }

    func poster(_ item: MediaItem) -> @MainActor () async throws -> Data {
        let context = self, key = item.posterKey
        return {
            if item.kind == .pdf { return try MediaPoster.pdf(try await context.file(item), noteKey: key) }
            return try await MediaPoster.video(try await context.playable(item), noteKey: key)
        }
    }

    func file(_ item: MediaItem) async throws -> URL {
        try await ImageStore.shared.file(item.id, fetch: bytes(item))
    }

    func copy(_ item: MediaItem) async -> URL? {
        guard let file = try? await file(item) else { return nil }
        return MediaItem.named(file, as: item.fileName)
    }
}
