import OrZenKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// One picture of a row, where the row's layout puts it: drawn when it is here, a box while it
/// loads, a line saying so when it could not be read.
struct ShownPicture {
    var id: String
    var image: PlatformImage?
    var failed: Bool
    var alt: String
    var frame: CGRect

    /// The words under it: its own, or that it could not be read.
    var caption: String {
        guard failed else { return alt }
        return alt.isEmpty ? String(localized: "图片读取失败") : String(localized: "图片读取失败：\(alt)")
    }

    /// What it is read out as: one that could not be read says so, as its box does.
    var spoken: String { failed ? caption : alt.isEmpty ? String(localized: "图片") : alt }
}

/// A file sent with a message, on its tile in the bubble: each app draws its own.
@MainActor
protocol AttachmentTileView: AnyObject {
    var onOpen: (() -> Void)? { get set }
    /// What the viewer knows it by, which a video's picture is not.
    var mediaId: String { get set }
    func show(_ attachment: AttachmentRef, key: String, image: PlatformImage?)
    func arrived(_ image: PlatformImage?, for key: String)
}

/// What the transcript's rows of media show, the same on the Mac and the phone: the pictures and
/// what they are fetched by, a picture from the web only once asked for, a video's or PDF's first
/// picture, what a file's line says.
extension TranscriptRows {
    var mediaContext: MediaContext { MediaContext(host: host, conversationId: model?.id) }

    /// A row of pictures: each as it is now, those not here yet asked for.
    func pictures(_ refs: [MediaRef], frames: [CGRect]) -> [ShownPicture] {
        let store = ImageStore.shared
        return refs.enumerated().map { index, ref in
            let item = MediaItem(ref, scope: imageScope)
            let waiting = ref.isWeb && !remoteAllowed.contains(item.id)
            if !waiting { awaitPicture(item.id, fetch: mediaContext.bytes(item)) }
            #if os(macOS)
            let label = waiting ? String(localized: "网络图片 · \(URL(string: ref.source)?.host ?? ref.source) · 点击载入") : ref.alt
            #else
            let label = waiting ? String(localized: "网络图片 · \(URL(string: ref.source)?.host ?? ref.source) · 点按载入") : ref.alt
            #endif
            return ShownPicture(id: item.id, image: store.image(item.id), failed: store.size(item.id) == .zero, alt: label, frame: frames[index])
        }
    }

    /// A picture of a row tapped: one from the web loads first, then opens like any other.
    func picked(_ index: Int, of refs: [MediaRef], open: (MediaItem) -> Void) {
        guard refs.indices.contains(index) else { return }
        let item = MediaItem(refs[index], scope: imageScope)
        if refs[index].isWeb, !remoteAllowed.contains(item.id) {
            remoteAllowed.insert(item.id)
            awaitPicture(item.id, fetch: mediaContext.bytes(item))
        } else {
            open(item)
        }
    }

    /// The picture of a step: what it read or made, or what its tool handed back.
    func stepPicture(_ detail: StepDetail) -> (item: MediaItem, shown: ShownPicture) {
        let store = ImageStore.shared
        let item = MediaItem(detail, scope: imageScope)
        let size = store.size(item.id)
        awaitPicture(item.id, fetch: mediaContext.bytes(item))
        let box = ImageMetrics.size(size, column: DetailMetrics.textWidth(detail, column: columnWidth), maxHeight: ImageMetrics.stepHeight)
        return (item, ShownPicture(id: item.id, image: store.image(item.id), failed: size == .zero, alt: item.name, frame: CGRect(origin: .zero, size: box)))
    }

    /// The sound of a step, as its tool handed it back: as wide as a sound in an answer, or the
    /// step's text.
    func stepSoundSize(_ detail: StepDetail) -> CGSize {
        CGSize(width: min(MediaMetrics.soundWidth, DetailMetrics.textWidth(detail, column: columnWidth)), height: MediaMetrics.soundHeight)
    }

    /// Under a file's name: a PDF's pages, a file's size.
    func fileDetail(_ item: MediaItem, attachment: AttachmentRef?) -> String {
        var parts: [String] = []
        if item.kind == .pdf, let pages = ImageStore.shared.note(item.posterKey) { parts.append(String(localized: "\(Int(pages)) 页")) }
        if let attachment { parts.append(ByteCountFormatter.string(fromByteCount: Int64(attachment.size), countStyle: .file)) }
        return parts.joined(separator: " · ")
    }

    /// A video's or PDF's first picture, made on its machine; none for one on the web.
    func requestPoster(_ item: MediaItem, web: Bool) {
        guard !web else { return }
        awaitPicture(item.posterKey, fetch: mediaContext.poster(item))
    }

    /// A file sent with a message on its tile: its picture, a video's first picture, asked for
    /// when it is not here, or when it failed to arrive (its Host down a moment).
    func setUp(_ tile: some AttachmentTileView, _ attachment: AttachmentRef, open: @escaping (MediaItem) -> Void) {
        guard let host else { return }
        let item = MediaItem(attachment, host: host.id)
        let store = ImageStore.shared
        let picture = item.kind == .video ? item.posterKey : item.id
        tile.show(attachment, key: picture, image: store.image(picture))
        tile.mediaId = item.id
        tile.onOpen = { open(item) }
        guard item.kind == .image || item.kind == .video, store.awaited(picture) else { return }
        store.request(picture, fetch: item.kind == .video ? mediaContext.poster(item) : mediaContext.bytes(item)) { [weak tile] in
            tile?.arrived(store.image(picture), for: picture)
        }
    }
}
