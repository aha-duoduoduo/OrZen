import Foundation

public enum MediaKind: String, Sendable, Hashable {
    case image, video, audio, pdf, page, file

    public static func of(_ source: String) -> MediaKind? {
        let path = source.hasPrefix("http") ? (URL(string: source)?.path ?? source) : source
        switch (path as NSString).pathExtension.lowercased() {
        case "png", "jpg", "jpeg", "gif", "webp", "heic", "bmp", "tif", "tiff", "svg": return .image
        case "mp4", "m4v", "mov": return .video
        case "mp3", "m4a", "aac", "wav", "aif", "aiff", "flac", "caf": return .audio
        case "pdf": return .pdf
        case "html", "htm": return .page
        default: return nil
        }
    }

    public static func of(_ attachment: AttachmentRef) -> MediaKind {
        if attachment.mimeType.hasPrefix("image/") { return .image }
        if attachment.mimeType.hasPrefix("audio/") { return of(attachment.name) == .audio ? .audio : .file }
        if attachment.mimeType.hasPrefix("video/") { return of(attachment.name) == .video ? .video : .file }
        return of(attachment.name) ?? .file
    }

    var showsFromName: Bool { self == .image || self == .video || self == .audio || self == .pdf }
}

public struct MediaRef: Sendable, Equatable, Hashable {
    public var source: String
    public var alt: String
    public var kind: MediaKind
    public var attachment: AttachmentRef?
    public var shownBy: String?

    public init(source: String, alt: String, kind: MediaKind, attachment: AttachmentRef? = nil) {
        self.source = source; self.alt = alt; self.kind = kind; self.attachment = attachment
    }

    public var isWeb: Bool { source.lowercased().hasPrefix("http://") || source.lowercased().hasPrefix("https://") }

    public var name: String {
        if !alt.isEmpty { return alt }
        if let attachment { return attachment.name }
        return ((URL(string: source)?.path ?? source) as NSString).lastPathComponent
    }

    static func kept(_ value: JSONValue?) -> [String: AttachmentRef] {
        var kept: [String: AttachmentRef] = [:]
        for entry in value?.array ?? [] {
            if let source = entry["source"]?.string, let attachment = AttachmentRef.list(.array([entry])).first { kept[source] = attachment }
        }
        return kept
    }
}

extension MarkdownBlock {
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
