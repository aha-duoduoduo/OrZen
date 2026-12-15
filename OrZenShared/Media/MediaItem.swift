import Foundation
import OrZenKit

/// Something the viewer and the transcript's rows show: where its bytes come from, and the key the
/// store knows it by. Attachments keep their bytes for good, so their key is the machine's and
/// their id; a path or address is what it held when the item that names it was written, in this
/// conversation.
struct MediaItem: Identifiable {
    enum Origin {
        case attachment(AttachmentRef)
        case source(String)
        /// Waiting in the composer, not on the Host yet.
        case picture(PlatformImage)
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

    /// What the key of an image shown in a row is, given the machine and conversation (`scope`).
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

    init(pending picture: PlatformImage, id: String, name: String) {
        self.id = "pending|\(id)"
        kind = .image
        self.name = name
        origin = .picture(picture)
    }

    /// What a copy of it is called, with its extension, which a name given in an answer may lack.
    var fileName: String {
        switch origin {
        case .attachment(let attachment): attachment.name
        case .source(let source):
            MediaItem.isWeb(source) ? (URL(string: source)?.lastPathComponent ?? name) : (MediaContext.path(source) as NSString).lastPathComponent
        case .picture: (name as NSString).pathExtension.isEmpty ? name + ".png" : name
        }
    }

    /// Markdown, which reads set as a document wherever it is opened.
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

    /// The picture a video or a PDF shows before it opens, by the key of its row's image.
    var posterKey: String { "poster|\(id)" }
}

/// What the viewer goes through, and where it starts.
struct MediaGallery {
    var items: [MediaItem]
    var start: Int
    /// Takes one out of what waits to be sent, from the viewer of the composer's files.
    var remove: ((MediaItem) -> Void)?
    /// Looks for what the conversation shows in the stretches that are not here; `found`, told of all
    /// there is as more is read, says whether it is still wanted.
    var more: ((_ found: @escaping @MainActor ([MediaItem]) -> Bool) -> Void)?
}

extension MediaGallery {
    /// Everything a conversation's rows show that the viewer shows, in their order, opened at `item`.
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
            default:
                break
            }
        }
        return items
    }
}

/// How a conversation's media reach this device, from its machine.
@MainActor
struct MediaContext {
    let host: HostModel?
    let conversationId: String?

    /// A picture's bytes: from the web, inline data, a copy on the Host, or a file on its machine.
    func bytes(_ item: MediaItem) -> @MainActor () async throws -> Data {
        let host = self.host, conversation = conversationId, origin = item.origin
        return {
            switch origin {
            case .picture(let picture):
                return picture.encodedPNG ?? Data()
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

    /// A file named by a path, as a link or an image writes it.
    nonisolated static func path(_ source: String) -> String {
        var path = source
        if path.hasPrefix("file://"), let url = URL(string: path) { path = url.path }
        return path.removingPercentEncoding ?? path
    }

    /// Where a player reads it: the web address, or the copy on the Host, made now for a path no
    /// turn kept.
    func playable(_ item: MediaItem) async throws -> URL {
        guard let host else { throw CancellationError() }
        switch item.origin {
        case .picture:
            throw CocoaError(.fileReadUnknown)
        case .attachment(let attachment):
            guard let url = host.connection.playable(attachment: attachment.id) else { throw CocoaError(.fileReadUnknown) }
            return url
        case .source(let source):
            if MediaItem.isWeb(source), let url = URL(string: source) { return url }
            guard let conversationId else { throw CancellationError() }
            let kept = try await host.kept(Self.path(source), in: conversationId)
            guard let url = host.connection.playable(attachment: kept.id) else { throw CocoaError(.fileReadUnknown) }
            return url
        }
    }

    /// The picture a video or PDF shows before it opens.
    func poster(_ item: MediaItem) -> @MainActor () async throws -> Data {
        let context = self, key = item.posterKey
        return {
            if item.kind == .pdf { return try MediaPoster.pdf(try await context.file(item), noteKey: key) }
            return try await MediaPoster.video(try await context.playable(item), noteKey: key)
        }
    }

    /// The file in the cache, fetched when it is not there yet: what shows it whole, and what is
    /// shared or saved.
    func file(_ item: MediaItem) async throws -> URL {
        try await ImageStore.shared.file(item.id, fetch: bytes(item))
    }

    /// A copy named as it should be, for what leaves the app: shared, saved, opened elsewhere.
    func copy(_ item: MediaItem) async -> URL? {
        guard let file = try? await file(item) else { return nil }
        return MediaItem.named(file, as: item.fileName)
    }
}
