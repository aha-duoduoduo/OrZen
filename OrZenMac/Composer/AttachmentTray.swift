import AppKit
import OrZenKit
import UniformTypeIdentifiers

@MainActor
final class PendingAttachment {
    enum State { case uploading, ready(AttachmentRef), failed(String), pasted(String), folder(String) }
    let name: String
    let type: String
    var preview: NSImage?
    var duration: Double?
    var state = State.uploading

    init(name: String, type: String, preview: NSImage?) {
        self.name = name
        self.type = type
        self.preview = preview
    }

    var ref: AttachmentRef? { if case .ready(let ref) = state { return ref }; return nil }
    var isUploading: Bool { if case .uploading = state { return true }; return false }
    var isFailed: Bool { if case .failed = state { return true }; return false }
    /// Uploading or failed: nothing is sent until it is up, or taken out. Sent, a failed one was
    /// left out without a word.
    var holdsSending: Bool { isUploading || isFailed }
    var pasted: String? { if case .pasted(let text) = state { return text }; return nil }
    var folder: String? { if case .folder(let path) = state { return path }; return nil }
    var isVideo: Bool { type.hasPrefix("video/") }
    var isPicture: Bool { preview != nil && (type.hasPrefix("image/") || isVideo) }
    var opens: Bool { pasted != nil || folder != nil || preview != nil || ref != nil }

    static func pasted(_ text: String) -> PendingAttachment {
        let attachment = PendingAttachment(name: String(localized: "\(lineCount(text)) 行文字"), type: "text/plain", preview: nil)
        attachment.state = .pasted(text)
        return attachment
    }

    /// Files already on the Host, a picture not at hand fetched: `arrived` once it is there.
    static func tiles(_ refs: [AttachmentRef], host: HostModel, arrived: @escaping @MainActor () -> Void) -> [PendingAttachment] {
        let store = ImageStore.shared
        return refs.map { ref in
            let key = ImageStore.attachmentKey(host: host.id, id: ref.id)
            let tile = PendingAttachment(name: ref.name, type: ref.mimeType, preview: store.image(key))
            tile.state = .ready(ref)
            if ref.isImage, tile.preview == nil {
                store.request(key, fetch: { [weak host] in try await host?.attachment(ref.id) ?? Data() }) { [weak tile] in
                    guard let tile, let image = store.image(key) else { return }
                    tile.preview = image
                    arrived()
                }
            }
            return tile
        }
    }

    static func folder(_ url: URL) -> PendingAttachment {
        let attachment = PendingAttachment(name: url.lastPathComponent, type: "inode/directory", preview: nil)
        attachment.state = .folder(url.path)
        return attachment
    }

    /// Pasted text this long goes in a tile rather than filling the field.
    static func isLong(_ text: String) -> Bool { text.count >= 2000 || lineCount(text) >= 40 }

    /// Its lines, not counting the break a copied block usually ends with.
    private static func lineCount(_ text: String) -> Int {
        text.trimmingCharacters(in: .newlines).split(separator: "\n", omittingEmptySubsequences: false).count
    }

    static let maxBytes = 1 << 30

    static func describe(_ url: URL) -> (name: String, type: String) {
        let type = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        return (url.lastPathComponent, type)
    }

    func readVideo(_ url: URL) async {
        let (image, seconds) = await MediaPoster.thumbnail(url)
        duration = seconds
        if let image { preview = NSImage(cgImage: image, size: NSSize(width: image.width, height: image.height)) }
    }
}

@MainActor
final class AttachmentTray: NSView {
    static let tile: CGFloat = 56
    private static let nameHeight: CGFloat = 18
    var onRemove: ((Int) -> Void)?
    var onOpen: ((Int) -> Void)?
    var onResize: (() -> Void)?

    private var tiles: [TrayTile] = []
    private var count = 0
    private let badge = CountBadge()
    private var spread = false
    private var offset: CGFloat = 0
    private var rowWidth: CGFloat = 0

    override var isFlipped: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        badge.isHidden = true
        addSubview(badge)
    }
    required init?(coder: NSCoder) { fatalError() }

    private var piled: Bool { count > 1 && !spread }
    private var named: Bool { !piled && tiles.prefix(count).contains { !$0.isPicture } }

    var height: CGFloat { Self.tile + (named ? Self.nameHeight : 0) }

    func tileFrame(at index: Int) -> CGRect? {
        guard tiles.indices.contains(index), index < count else { return nil }
        let frame = tiles[index].frame
        return CGRect(x: frame.minX, y: frame.minY, width: Self.tile, height: Self.tile)
    }

    func show(_ attachments: [PendingAttachment]) {
        while tiles.count < attachments.count {
            let tile = TrayTile(frame: .zero)
            tile.onRemove = { [weak self, weak tile] in
                guard let self, let tile, let at = self.tiles.firstIndex(where: { $0 === tile }) else { return }
                self.onRemove?(at)
            }
            tile.onOpen = { [weak self, weak tile] in
                guard let self, let tile, let at = self.tiles.firstIndex(where: { $0 === tile }) else { return }
                if self.piled { return self.spreadOut() }
                self.onOpen?(at)
            }
            tiles.append(tile)
            addSubview(tile, positioned: .below, relativeTo: badge)
        }
        let before = height
        count = attachments.count
        if count < 2 { spread = false }
        for (index, tile) in tiles.enumerated() {
            tile.isHidden = index >= count
            if index < count { tile.show(attachments[index]) }
        }
        place(animated: false)
        if height != before { onResize?() }
    }

    private func spreadOut() {
        spread = true
        offset = 0
        place(animated: true)
        onResize?()
    }

    override func mouseDown(with event: NSEvent) {}
    override func mouseUp(with event: NSEvent) {
        guard spread, count > 1 else { return }
        spread = false
        place(animated: true)
        onResize?()
    }

    override func scrollWheel(with event: NSEvent) {
        let room = rowWidth - bounds.width
        guard !piled, room > 0 else { return super.scrollWheel(with: event) }
        let across = event.scrollingDeltaX, down = event.scrollingDeltaY
        let delta = abs(across) >= abs(down) ? across : down
        let step = event.hasPreciseScrollingDeltas ? delta : delta * 10
        let next = min(max(offset - step, 0), room)
        guard next != offset else { return }
        offset = next
        place(animated: false)
    }

    override func layout() {
        super.layout()
        place(animated: false)
    }

    private func place(animated: Bool) {
        let shown = Array(tiles.prefix(count))
        rowWidth = piled ? 0 : shown.reduce(0) { $0 + ($1.isPicture ? Self.tile : Self.tile + 12) + 10 } - 10
        offset = min(max(offset, 0), max(0, rowWidth - bounds.width))
        var x: CGFloat = -offset
        for (index, tile) in shown.enumerated() {
            let frame: CGRect
            let angle: CGFloat
            if piled {
                frame = CGRect(x: CGFloat(min(index, 2)) * 6, y: 0, width: Self.tile, height: Self.tile)
                angle = [0, -4, -9][min(index, 2)]
                tile.alphaValue = index < 3 ? 1 : 0
            } else {
                let width = tile.isPicture ? Self.tile : Self.tile + 12
                frame = CGRect(x: x, y: 0, width: width, height: height)
                angle = 0
                tile.alphaValue = 1
                x += width + 10
            }
            tile.piled = piled
            tile.layer?.zPosition = CGFloat(-index)
            if animated {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.26
                    context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    tile.animator().frame = frame
                    tile.animator().frameCenterRotation = angle
                }
            } else {
                tile.frame = frame
                tile.frameCenterRotation = angle
            }
        }
        badge.count = count
        badge.isHidden = !piled
        let size = badge.fittingSize
        badge.frame = CGRect(x: Self.tile + 12 - size.width / 2, y: -6, width: size.width, height: size.height)
        layFade()
    }

    private func layFade() {
        let before = offset > 0.5, after = offset < rowWidth - bounds.width - 0.5
        guard !piled, before || after else {
            layer?.mask = nil
            return
        }
        wantsLayer = true
        let fade = layer?.mask as? CAGradientLayer ?? CAGradientLayer()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        EdgeFade.lay(fade, height: bounds.width, top: before ? EdgeFade.length : 0, bottom: after ? EdgeFade.length : 0)
        fade.startPoint = CGPoint(x: 0, y: 0.5)
        fade.endPoint = CGPoint(x: 1, y: 0.5)
        fade.frame = CGRect(x: 0, y: -12, width: bounds.width, height: bounds.height + 24)
        layer?.mask = fade
        CATransaction.commit()
    }
}

extension AttachmentTray {
    /// The file opened large, the others beside it; one that cannot be shown in OrZen, outside.
    func showFile(at index: Int, of attachments: @escaping () -> [PendingAttachment], context: MediaContext, remove: @escaping (Int) -> Void) {
        guard let controller = window?.windowController as? MainWindowController else { return }
        var items: [MediaItem] = []
        var owners: [String: PendingAttachment] = [:]
        var start = 0
        for (at, attachment) in attachments().enumerated() {
            let item: MediaItem
            if let ref = attachment.ref, let host = context.host {
                item = MediaItem(ref, host: host.id)
            } else if let preview = attachment.preview, !attachment.isVideo {
                item = MediaItem(pending: preview, id: "\(at)-\(attachment.name)", name: attachment.name)
            } else {
                continue
            }
            guard item.kind == .image || item.kind == .video || item.kind == .pdf else {
                if at == index { return context.openOutside(item) }
                continue
            }
            if at == index { start = items.count }
            items.append(item)
            owners[item.id] = attachment
        }
        guard !items.isEmpty else { return }
        func place(of id: String) -> Int? { owners[id].flatMap { owner in attachments().firstIndex { $0 === owner } } }
        let gallery = MediaGallery(items: items, start: start) { item in
            if let at = place(of: item.id) { remove(at) }
        }
        controller.showMedia(gallery, context: context) { [weak self] shown in
            guard let self, let at = place(of: shown.id), let frame = tileFrame(at: at) else { return nil }
            return convert(frame, to: nil)
        }
    }
}

private final class CountBadge: NSView {
    var count = 0 { didSet { if count != oldValue { needsDisplay = true } } }
    override var isFlipped: Bool { true }
    private var text: NSAttributedString { LineText.string("\(count)", font: .systemFont(ofSize: 11, weight: .bold), color: Theme.solidInk) }
    override var fittingSize: NSSize { NSSize(width: max(20, ceil(LineText.width(text)) + 10), height: 20) }
    override func draw(_ dirtyRect: NSRect) {
        Theme.solid.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
        let width = LineText.width(text)
        LineText.draw(text, width: width, in: CGRect(x: (bounds.width - width) / 2, y: 0, width: width + 1, height: bounds.height))
    }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private final class TrayTile: HoverView {
    var onRemove: (() -> Void)?
    var onOpen: (() -> Void)?
    var piled = false { didSet { if piled != oldValue { hoverChanged() } } }
    private let spinner = GlyphView()
    private let remove = IconButton(symbol: "xmark.circle.fill", size: 14, color: Theme.t2)
    private var attachment: PendingAttachment?
    private static let radius: CGFloat = 14

    var isPicture: Bool { attachment?.isPicture == true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        addSubview(spinner)
        // Faded out rather than hidden: VoiceOver still finds it, and a pointer over it is a
        // pointer over the tile, which brings it up.
        remove.alphaValue = 0
        remove.action = { [weak self] in self?.onRemove?() }
        remove.setAccessibilityLabel(String(localized: "移除"))
        addSubview(remove)
    }
    required init?(coder: NSCoder) { fatalError() }

    private var square: CGRect {
        CGRect(x: (bounds.width - AttachmentTray.tile) / 2, y: 0, width: AttachmentTray.tile, height: AttachmentTray.tile)
    }

    func show(_ attachment: PendingAttachment) {
        self.attachment = attachment
        spinner.glyph = attachment.isUploading ? .running : nil
        spinner.isHidden = !attachment.isUploading
        switch attachment.state {
        case .failed(let message): toolTip = message
        case .pasted(let text): toolTip = String(text.prefix(400))
        case .folder(let path): toolTip = path
        default: toolTip = attachment.name
        }
        setAccessibilityLabel(attachment.name)
        needsLayout = true
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {}
    override func mouseUp(with event: NSEvent) {
        guard piled || attachment?.opens == true, bounds.contains(convert(event.locationInWindow, from: nil)) else { return }
        onOpen?()
    }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { piled || attachment?.opens == true ? .button : .image }
    override func accessibilityPerformPress() -> Bool {
        guard piled || attachment?.opens == true else { return false }
        onOpen?()
        return true
    }

    override func hoverChanged() {
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.12
            remove.animator().alphaValue = hovering && !piled ? 1 : 0
        }
        needsDisplay = true
    }

    override func layout() {
        super.layout()
        let square = self.square
        spinner.frame = CGRect(x: square.midX - 7, y: square.midY - 7, width: 14, height: 14)
        remove.frame = CGRect(x: square.maxX - 16, y: -4, width: 18, height: 18)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let attachment, let context = NSGraphicsContext.current?.cgContext else { return }
        let square = self.square
        let shape = NSBezierPath(roundedRect: square, xRadius: Self.radius, yRadius: Self.radius)
        let dim: CGFloat = attachment.isUploading ? 0.5 : 1
        if let preview = attachment.preview {
            NSGraphicsContext.saveGraphicsState()
            shape.addClip()
            preview.draw(in: MediaMetrics.filling(preview.size, in: square), from: .zero, operation: .sourceOver, fraction: dim, respectFlipped: true, hints: nil)
            if attachment.isVideo { drawVideoMarks(attachment, in: square) }
            NSGraphicsContext.restoreGraphicsState()
        } else {
            (piled ? Theme.overlayFill : Theme.raise).setFill()
            shape.fill()
            if attachment.pasted != nil {
                if let icon = Symbol.image("text.alignleft", size: 16, color: Theme.t2) { Symbol.draw(icon, centeredIn: square) }
            } else if !attachment.isUploading {
                context.saveGState()
                context.setAlpha(dim)
                FileGlyph.draw(folder: attachment.folder != nil, in: context, rect: square.insetBy(dx: 12, dy: 12))
                context.restoreGState()
            }
        }
        Theme.line.setStroke()
        shape.lineWidth = 1
        shape.stroke()
        if case .failed = attachment.state {
            Theme.fail.setStroke()
            let ring = NSBezierPath(roundedRect: square.insetBy(dx: 0.75, dy: 0.75), xRadius: Self.radius - 0.5, yRadius: Self.radius - 0.5)
            ring.lineWidth = 1.5
            ring.stroke()
        }
        guard !piled, !attachment.isPicture else { return }
        let name = LineText.string(attachment.name, font: Theme.meta(), color: Theme.t3)
        let width = min(bounds.width, ceil(LineText.width(name)))
        LineText.draw(name, in: CGRect(x: (bounds.width - width) / 2, y: square.maxY + 2, width: width, height: 16))
    }

    private func drawVideoMarks(_ attachment: PendingAttachment, in square: CGRect) {
        let disc = CGRect(x: square.midX - 10, y: square.midY - 10, width: 20, height: 20)
        NSColor(white: 0, alpha: 0.45).setFill()
        NSBezierPath(ovalIn: disc).fill()
        if let play = Symbol.image("play.fill", size: 9, color: .white) { Symbol.draw(play, centeredIn: disc.offsetBy(dx: 1, dy: 0)) }
        guard let seconds = attachment.duration, seconds.isFinite else { return }
        let text = TimeText.clock(seconds: seconds.rounded())
        let shadow = NSShadow()
        shadow.shadowColor = NSColor(white: 0, alpha: 0.7)
        shadow.shadowBlurRadius = 2
        shadow.shadowOffset = NSSize(width: 0, height: -1)
        let label = NSAttributedString(string: text, attributes: [.font: NSFont.systemFont(ofSize: 10, weight: .semibold), .foregroundColor: NSColor.white, .shadow: shadow])
        label.draw(at: CGPoint(x: square.minX + 5, y: square.maxY - 16))
    }
}
