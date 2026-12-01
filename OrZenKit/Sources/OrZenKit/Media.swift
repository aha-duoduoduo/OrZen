import Foundation

/// How an app shows a file an answer shows: by what its name says.
public enum MediaKind: String, Sendable, Hashable {
    case image, video, audio, pdf, page, file

    /// What a path or address names, or nil when its extension says nothing.
    public static func of(_ source: String) -> MediaKind? {
        let path = source.hasPrefix("http") ? (URL(string: source)?.path ?? source) : source
        switch (path as NSString).pathExtension.lowercased() {
        case "png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "tif", "tiff", "svg": return .image
        // What AVFoundation plays. WebM is not among them, so it shows as a file.
        case "mp4", "m4v", "mov": return .video
        case "mp3", "m4a", "aac", "wav", "aif", "aiff", "flac", "caf": return .audio
        case "pdf": return .pdf
        case "html", "htm": return .page
        default: return nil
        }
    }

    /// An attachment by its type, then by its name.
    public static func of(_ attachment: AttachmentRef) -> MediaKind {
        if attachment.mimeType.hasPrefix("image/") { return .image }
        if attachment.mimeType.hasPrefix("audio/") { return of(attachment.name) == .audio ? .audio : .file }
        if attachment.mimeType.hasPrefix("video/") { return of(attachment.name) == .video ? .video : .file }
        return of(attachment.name) ?? .file
    }

    /// Worth a place of its own when a line names nothing else: not a page, which names a file
    /// as often as it shows one.
    var showsFromName: Bool { self == .image || self == .video || self == .audio || self == .pdf }
}

/// A file an answer shows, as its text named it. `attachment`: the copy the Host kept of it, once
/// the turn has ended (`data.media`).
public struct MediaRef: Sendable, Equatable, Hashable {
    public var source: String
    public var alt: String
    public var kind: MediaKind
    public var attachment: AttachmentRef?
    /// The item whose text named it. A path shows what it held while that item was written, so
    /// the same path in a later answer, such as a new screenshot, is another picture.
    public var shownBy: String?

    public init(source: String, alt: String, kind: MediaKind, attachment: AttachmentRef? = nil) {
        self.source = source; self.alt = alt; self.kind = kind; self.attachment = attachment
    }

    public var isWeb: Bool { source.lowercased().hasPrefix("http://") || source.lowercased().hasPrefix("https://") }

    /// The name to show it by.
    public var name: String {
        if !alt.isEmpty { return alt }
        if let attachment { return attachment.name }
        return ((URL(string: source)?.path ?? source) as NSString).lastPathComponent
    }

    /// The copies the Host kept of what an item shows, by how its text named them.
    static func kept(_ value: JSONValue?) -> [String: AttachmentRef] {
        var kept: [String: AttachmentRef] = [:]
        for entry in value?.array ?? [] {
            if let source = entry["source"]?.string, let attachment = AttachmentRef.list(.array([entry])).first { kept[source] = attachment }
        }
        return kept
    }
}

extension MarkdownBlock {
    /// The block of item `item`, with the copies the Host kept of what it shows.
    func holding(_ kept: [String: AttachmentRef], shownBy item: String) -> MarkdownBlock {
        guard case .media(let refs) = self else { return self }
        return .media(refs.map { ref in
            var ref = ref
            ref.shownBy = item
            ref.attachment = kept[ref.source] ?? ref.attachment
            return ref
        })
    }
}
