import AppKit
import OrZenKit

/// The document on the card: reads like text, its pictures loaded through the machine the file is
/// on, relative to the file's folder. A picture opens in the viewer, among the others in the file;
/// a link goes where one in an answer does, one within the file scrolls there.
final class DocumentView: NSScrollView, NSTextViewDelegate {
    private let textView = TranscriptTextView()
    private let anchors: [String: Int]
    private let folder: String?
    private let context: MediaContext
    private let scope: String

    init(_ document: DocumentText, path: String?, host: HostModel?, conversationId: String?) {
        anchors = document.anchors
        folder = path.map { ($0 as NSString).deletingLastPathComponent }
        context = MediaContext(host: host, conversationId: conversationId)
        scope = "\(host?.id ?? "")|\(conversationId ?? "")"
        super.init(frame: .zero)
        drawsBackground = false
        hasVerticalScroller = true
        autohidesScrollers = true
        scrollerStyle = .overlay
        let view = textView
        view.textContainerInset = NSSize(width: 16, height: 12)
        view.isVerticallyResizable = true
        view.autoresizingMask = [.width]
        view.maxSize = CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
        view.textStorage?.setAttributedString(document.text)
        view.delegate = self
        // Written from the file's folder, not the conversation's.
        view.followLink = { [weak self] link in self?.follow(link) }
        view.drawBehind = { [weak view] rect in
            guard let view, let storage = view.textStorage, let layout = view.layoutManager, let container = view.textContainer else { return }
            DocumentText.drawBoxes(storage, layout: layout, container: container, origin: view.textContainerOrigin, in: rect)
        }
        documentView = view
        load()
    }
    required init?(coder: NSCoder) { fatalError() }

    private func load() {
        guard let storage = textView.textStorage else { return }
        DocumentText.loadPictures(in: storage, folder: folder, context: context, scope: scope) { [weak self] at in
            guard let self else { return }
            self.textView.layoutManager?.invalidateLayout(forCharacterRange: NSRange(location: at, length: 1), actualCharacterRange: nil)
            self.textView.needsDisplay = true
        }
    }

    /// A picture that is a link goes there; any other opens in the viewer.
    func textView(_ view: NSTextView, clickedOn cell: NSTextAttachmentCellProtocol, in frame: NSRect, at index: Int) {
        if let link = view.textStorage?.attribute(.link, at: index, effectiveRange: nil) as? String { return follow(link) }
        guard let picture = (cell as? PictureCell)?.picture, let opened = picture.item, picture.shown != nil, let storage = view.textStorage,
              let gallery = DocumentText.gallery(in: storage, opening: opened), let controller = window?.windowController as? MainWindowController else { return }
        controller.showMedia(gallery, context: context) { [weak view] shown in
            guard shown.id == opened.id, let view else { return nil }
            return view.convert(frame, to: nil)
        }
    }

    private func follow(_ link: String) {
        if let name = DocumentText.anchor(link) {
            if let at = anchors[name] { scroll(to: at) }
            return
        }
        if OpenWith.isAddress(link), let url = URL(string: link) {
            NSWorkspace.shared.open(url)
            return
        }
        let whole = DocumentText.resolved(FileLink.place(of: link).path, folder: folder) ?? link
        if let open = transcriptActions?.previewLink(whole) { open() } else { transcriptActions?.openLink(whole) }
    }

    private func scroll(to location: Int) {
        guard let layout = textView.layoutManager, let container = textView.textContainer else { return }
        layout.ensureLayout(for: container)
        let glyphs = layout.glyphRange(forCharacterRange: NSRange(location: location, length: 1), actualCharacterRange: nil)
        let box = layout.boundingRect(forGlyphRange: glyphs, in: container)
        let wanted = CGRect(origin: CGPoint(x: 0, y: box.minY + textView.textContainerOrigin.y - 8), size: contentView.bounds.size)
        contentView.scroll(to: contentView.constrainBoundsRect(wanted).origin)
        reflectScrolledClipView(contentView)
    }
}
