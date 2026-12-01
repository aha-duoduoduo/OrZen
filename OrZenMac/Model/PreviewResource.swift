import Foundation
import OrZenKit

/// A page or a file the right panel shows. A file is taken with the machine and conversation it
/// was linked from, so it is read from there whatever is chosen afterwards.
@MainActor
struct PreviewResource {
    enum Content: Equatable {
        case web(URL)
        case file(path: String, line: Int?)
        /// What a turn changed in a file, `path` as the turn's snapshot names it.
        case diff(turnId: String, path: String)
        /// The copy the Host kept of what a conversation showed.
        case attachment(AttachmentRef)
    }
    /// How it shows: a page in WebKit, Markdown set as a document, a picture, PDF, video or
    /// sound in the viewer's own pages, a file's changes as lines added and removed, anything else
    /// as text.
    enum Kind { case web, page, markdown, picture, document, video, text, diff }

    var content: Content
    /// The machine a file is on; nil for a page.
    var host: HostModel?
    var conversationId: String?

    var kind: Kind {
        let path: String
        switch content {
        case .diff: return .diff
        case .web: return .web
        case .file(let file, _): path = file
        case .attachment(let attachment): path = attachment.name
        }
        let type = (path as NSString).pathExtension.lowercased()
        if ["md", "markdown"].contains(type) { return .markdown }
        switch MediaKind.of(path) {
        case .page: return .page
        case .image: return .picture
        case .pdf: return .document
        case .video, .audio: return .video
        default: return .text
        }
    }

    /// As the viewer's pages take it.
    var mediaItem: MediaItem? {
        let scope = "\(host?.id ?? "")|\(conversationId ?? "")"
        switch content {
        case .attachment(let attachment): return host.map { MediaItem(attachment, host: $0.id) }
        case .file(let path, _): return MediaKind.of(path).map { MediaItem(MediaRef(source: path, alt: "", kind: $0), scope: scope) }
        default: return nil
        }
    }

    var name: String {
        switch content {
        case .web(let url): url.host.map { host in url.port.map { "\(host):\($0)" } ?? host } ?? url.absoluteString
        case .file(let path, _), .diff(_, let path): (path as NSString).lastPathComponent
        case .attachment(let attachment): attachment.name
        }
    }

    /// The whole address or path, shown under the pointer.
    var whole: String {
        switch content {
        case .web(let url): url.absoluteString
        case .file(let path, _), .diff(_, let path): isRemote ? "\(host?.name ?? "") · \(path)" : path
        case .attachment(let attachment): attachment.name
        }
    }

    var isRemote: Bool { host.map { $0.id != LocalHost.key } ?? false }

    /// A link in an answer as the panel shows it, or nil where it opens elsewhere: a page in the
    /// browser and a file on this Mac in the editor, unless `any` (the link's menu asked for the
    /// panel). HTML, Markdown, pictures, PDF, video and sound show here; so does any file on another
    /// machine, which no editor here reaches.
    static func link(_ link: String, host: HostModel?, conversation: Conversation?, any: Bool) -> PreviewResource? {
        let trimmed = link.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.hasPrefix("#") else { return nil }
        if let change = DiffLink.parse(trimmed) {
            guard let host, let conversation else { return nil }
            return PreviewResource(content: .diff(turnId: change.turn, path: change.path), host: host, conversationId: conversation.id)
        }
        if let url = URL(string: trimmed), OpenWith.isAddress(trimmed) {
            guard any, ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host?.isEmpty == false else { return nil }
            return PreviewResource(content: .web(url))
        }
        guard let host, let conversation else { return nil }
        var (path, line) = FileLink.place(of: trimmed)
        let remote = host.id != LocalHost.key
        if !remote, path.hasPrefix("~/") { path = NSHomeDirectory() + path.dropFirst(1) }
        if !path.hasPrefix("/"), !path.hasPrefix("~/") {
            guard !conversation.cwd.isEmpty else { return nil }
            path = (conversation.cwd as NSString).appendingPathComponent(path)
        }
        if !remote, !FileManager.default.fileExists(atPath: path) { return nil }
        let resource = PreviewResource(content: .file(path: path, line: line), host: host, conversationId: conversation.id)
        return any || remote || resource.kind != .text ? resource : nil
    }
}

/// A file made ready to show: where it is read from (a copy, for one on another machine) and,
/// for text, what it says, set in its colors.
struct LoadedPreview: @unchecked Sendable {
    var url: URL
    /// The copy's own folder, removed with it.
    var copy: URL?
    var text: NSAttributedString?
    var document: DocumentText?

    func removeCopy() {
        if let copy { try? FileManager.default.removeItem(at: copy) }
    }
}

enum PreviewLoader {
    /// Where copies of other machines' files are kept while shown; emptied at launch, so one left
    /// by a quit does not stay.
    static let copies = FileManager.default.temporaryDirectory.appendingPathComponent("OrZen Previews", isDirectory: true)
    /// Text past this shows cut: set in colors and laid out as one view, more would hold up the
    /// panel.
    private static let textLimit = 400_000

    @MainActor
    static func load(_ resource: PreviewResource) async throws -> LoadedPreview {
        if case .attachment(let attachment) = resource.content, let host = resource.host {
            let item = MediaItem(attachment, host: host.id)
            let file = try await MediaContext(host: host, conversationId: resource.conversationId).file(item)
            guard let copy = MediaItem.named(file, as: attachment.name) else { throw CocoaError(.fileReadUnknown) }
            let kind = resource.kind
            return try await Task.detached(priority: .userInitiated) {
                var ready = LoadedPreview(url: copy, copy: copy.deletingLastPathComponent())
                try set(&ready, kind: kind, data: Data(contentsOf: copy, options: .mappedIfSafe), path: copy.path)
                return ready
            }.value
        }
        guard case .file(let path, _) = resource.content else { throw CocoaError(.fileReadUnsupportedScheme) }
        let kind = resource.kind
        if !resource.isRemote {
            let url = URL(fileURLWithPath: path)
            return try await Task.detached(priority: .userInitiated) {
                var ready = LoadedPreview(url: url)
                if kind == .text || kind == .markdown { try set(&ready, kind: kind, data: Data(contentsOf: url, options: .mappedIfSafe), path: path) }
                return ready
            }.value
        }
        guard let host = resource.host, let conversation = resource.conversationId else { throw CocoaError(.fileNoSuchFile) }
        let data = try await host.file(path, in: conversation)
        return try await Task.detached(priority: .userInitiated) {
            let folder = copies.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let url = folder.appendingPathComponent((path as NSString).lastPathComponent)
            do {
                try data.write(to: url)
                var ready = LoadedPreview(url: url, copy: folder)
                try set(&ready, kind: kind, data: data, path: path)
                return ready
            } catch {
                try? FileManager.default.removeItem(at: folder)
                throw error
            }
        }.value
    }

    /// What a file of text shows: Markdown set as a document, the rest in its language's colors,
    /// as code is in answers. A file that is not text says so, and its first part shows when it is long.
    private nonisolated static func set(_ ready: inout LoadedPreview, kind: PreviewResource.Kind, data: Data, path: String) throws {
        guard kind == .text || kind == .markdown else { return }
        guard !data.prefix(8_000).contains(0), var string = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        if string.count > textLimit { string = String(string.prefix(textLimit)) + "\n…" }
        if kind == .markdown {
            ready.document = DocumentText.set(string)
        } else {
            ready.text = TextStyles.code(string, language: (path as NSString).pathExtension.lowercased())
        }
    }

    static func clearCopies() {
        try? FileManager.default.removeItem(at: copies)
    }
}
