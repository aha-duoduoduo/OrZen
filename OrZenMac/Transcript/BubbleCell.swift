import AppKit
import OrZenKit

/// Your message: the files sent with it, then the text in a bubble, both at the right edge. A long
/// one shows its first lines fading out, and a line to open the rest. A message you did not type
/// (`relayed`), opened from the line that says where it came from, is on the left instead, whole,
/// in a quiet box, the mark after its last word folding it again.
final class BubbleCell: TranscriptCell, MediaRow {
    /// The message's menu: on right-click, and from the button beside it on hover.
    var onMenu: (() -> NSMenu?)?
    var onOpen: (() -> Void)?
    var onFold: (() -> Void)?
    private let background = FillView(fill: Theme.bubble, radius: Theme.cardRadius)
    private let text = TranscriptTextView()
    /// Holds the text: a folded message is cut at its last shown line, which fades out.
    private let clip = FlippedView()
    private let fade = CAGradientLayer()
    private let more = IconButton(symbol: "ellipsis", size: 12, weight: .semibold, color: Theme.t3)
    /// Sent while its turn ran, into it: the queue's arrow, beside its first line.
    private let joinedMark = NSImageView()
    private let rest = NSButton()
    private var hiddenLines = 0
    private var relayed = false
    private lazy var fold: IconButton = {
        let button = IconButton(symbol: "chevron.up", size: 10, weight: .semibold, color: Theme.t3)
        button.toolTip = String(localized: "收起")
        button.setAccessibilityLabel(button.toolTip)
        button.action = { [weak self] in self?.onFold?() }
        background.addSubview(button)
        return button
    }()
    private var textSize = CGSize.zero
    private var attachments: [AttachmentRef] = []
    private var tiles: [AttachmentTile] = []

    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(background)
        clip.wantsLayer = true
        clip.layer?.masksToBounds = true
        clip.addSubview(text)
        background.addSubview(clip)
        // The fill is see-through, so the text fades by its own alpha, not under a painted cover.
        fade.colors = [NSColor.black.cgColor, NSColor.black.cgColor, NSColor.clear.cgColor]
        rest.isBordered = false
        rest.alignment = .left
        rest.target = self
        rest.action = #selector(openRest)
        background.addSubview(rest)
        more.isHidden = true
        more.toolTip = String(localized: "重来、编辑或分出新对话")
        more.setAccessibilityLabel(String(localized: "消息操作"))
        more.action = { [weak self] in self?.showMenu() }
        addSubview(more)
        joinedMark.isHidden = true
        joinedMark.toolTip = String(localized: "回答中途发出")
        joinedMark.setAccessibilityLabel(String(localized: "回答中途发出"))
        addSubview(joinedMark)
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self))
    }

    override func highlight(_ query: String?, current: Int?) { text.highlight(query, current: current) }

    // The arrow gives way to the actions where they would meet, beside a one-line message.
    override func mouseEntered(with event: NSEvent) {
        more.isHidden = onMenu == nil
        joinedMark.alphaValue = more.isHidden || !more.frame.intersects(joinedMark.frame) ? 1 : 0
    }
    override func mouseExited(with event: NSEvent) {
        more.isHidden = true
        joinedMark.alphaValue = 1
    }
    override func menu(for event: NSEvent) -> NSMenu? { onMenu?() }

    private func showMenu() {
        guard let menu = onMenu?() else { return }
        menu.popUp(positioning: nil, at: NSPoint(x: 0, y: more.bounds.maxY + 4), in: more)
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func openRest() { onOpen?() }

    /// The bubble, where a message sent flies to, and its words (its fill is a layer's color, which
    /// a picture of the view leaves out).
    var bubble: NSView { background }
    var bubbleWords: NSView { clip }

    /// Kept out of sight while the message flies here (`SendFlightView`).
    var held = false { didSet { background.alphaValue = held ? 0 : 1 } }

    func frame(ofMedia id: String) -> CGRect? { tiles.first { !$0.isHidden && $0.mediaId == id }?.frame }

    /// `tile` sets up each attachment's tile: its picture and what a click does. `hiddenLines`:
    /// the lines past the first ones of a long message, folded away.
    func configure(_ measured: MeasuredText?, queued: Bool, joined: Bool = false, hiddenLines: Int = 0, relayed: Bool = false, foldMark: Bool = true,
                   attachments: [AttachmentRef], tile: (AttachmentTile, AttachmentRef) -> Void) {
        text.show(measured)
        joinedMark.isHidden = !joined || relayed
        if joined, joinedMark.image == nil { joinedMark.image = Symbol.image("arrow.turn.down.right", size: 11, color: Theme.t3) }
        textSize = measured?.size ?? .zero
        self.hiddenLines = hiddenLines
        self.relayed = relayed
        background.fill = relayed ? Theme.raise : Theme.bubble
        background.radius = relayed ? 8 : Theme.cardRadius
        rest.isHidden = hiddenLines == 0
        clip.layer?.mask = hiddenLines > 0 ? fade : nil
        if hiddenLines > 0 {
            rest.attributedTitle = TextStyles.plain(String(localized: "展开其余 \(hiddenLines) 行"), font: Theme.meta(), color: Theme.t3, line: Theme.metaLine)
        }
        if relayed { fold.isHidden = !foldMark } else if fold.superview != nil { fold.isHidden = true }
        background.isHidden = (measured?.text.length ?? 0) == 0
        dim = queued ? Theme.dimmed : 1
        self.attachments = attachments
        while tiles.count < attachments.count {
            let view = AttachmentTile(frame: .zero)
            tiles.append(view)
            addSubview(view)
        }
        for (index, view) in tiles.enumerated() {
            view.isHidden = index >= attachments.count
            if index < attachments.count { tile(view, attachments[index]) }
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        if relayed { return layOutRelayed() }
        let width = column.width * Theme.bubbleMaxShare
        let files = AttachmentMetrics.layout(attachments, width: width)
        for (index, frame) in files.frames.enumerated() {
            tiles[index].frame = frame.offsetBy(dx: column.maxX - width, dy: column.minY)
        }
        let top = column.minY + files.height + (files.height > 0 ? AttachmentMetrics.gap : 0)
        let padding = Theme.bubblePadding
        let bubbleWidth = textSize.width + padding.left + padding.right
        let shown = hiddenLines > 0 ? BubbleMetrics.shown : textSize.height
        let footer = hiddenLines > 0 ? BubbleMetrics.footer : 0
        background.frame = CGRect(x: column.maxX - bubbleWidth, y: top, width: bubbleWidth, height: shown + footer + padding.top + padding.bottom)
        // The whole text in a frame cut at the shown lines; the last line and a half fade out.
        clip.frame = CGRect(x: padding.left, y: padding.top, width: textSize.width + 1, height: shown)
        text.frame = CGRect(x: 0, y: 0, width: textSize.width + 1, height: textSize.height)
        if hiddenLines > 0 {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            fade.frame = clip.bounds
            fade.locations = [0, NSNumber(value: Double(1 - Theme.readLine * 1.5 / shown)), 1]
            CATransaction.commit()
            rest.frame = CGRect(x: padding.left, y: padding.top + shown + 2, width: bubbleWidth - padding.left - padding.right, height: Theme.metaLine)
        }
        // Beside the bubble's last line, on its left.
        let anchor = background.isHidden ? (tiles.first?.frame ?? background.frame) : background.frame
        more.frame = CGRect(x: anchor.minX - 6 - 24, y: anchor.maxY - (Theme.bubblePadding.bottom + Theme.readLine / 2) - 12, width: 24, height: 24)
        joinedMark.frame = CGRect(x: anchor.minX - 6 - 24, y: anchor.minY + Theme.bubblePadding.top + Theme.readLine / 2 - 12, width: 24, height: 24)
    }
}

extension BubbleCell {
    /// On the left, at the column's edge as the line's words are; the box the column's width, the
    /// mark that folds it on the room kept after its last word. No actions beside it: what it
    /// offers is copying, on right-click.
    fileprivate func layOutRelayed() {
        let left = column.minX, width = column.width
        let files = AttachmentMetrics.layout(attachments, width: width)
        for (index, frame) in files.frames.enumerated() { tiles[index].frame = frame.offsetBy(dx: left, dy: column.minY) }
        let top = column.minY + files.height + (files.height > 0 ? AttachmentMetrics.gap : 0)
        let padding = RelayMetrics.padding
        background.frame = CGRect(x: left, y: top, width: width, height: textSize.height + padding.top + padding.bottom)
        clip.frame = CGRect(x: padding.left, y: padding.top, width: textSize.width + 1, height: textSize.height)
        text.frame = CGRect(x: 0, y: 0, width: textSize.width + 1, height: textSize.height)
        if let mark = text.lastCharacterRect() {
            let at = text.convert(mark, to: background)
            fold.frame = CGRect(x: at.midX - 10, y: at.midY - 10, width: 20, height: 20)
        }
        more.frame = .zero
    }
}

/// A file sent with a message: a picture as a square tile, any other file as a chip with its name
/// and size. Clicking opens it.
final class AttachmentTile: PressView, AttachmentTileView {
    var onOpen: (() -> Void)?
    private(set) var key = ""
    /// What the viewer knows it by, which a video's picture is not.
    var mediaId = ""
    private var attachment: AttachmentRef?
    private var image: NSImage?
    private let fill = FillView(fill: Theme.raise, radius: 10)

    override init(frame: NSRect) {
        super.init(frame: frame)
        fill.clickThrough = true
        addSubview(fill)
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(_ attachment: AttachmentRef, key: String, image: NSImage?) {
        self.attachment = attachment
        self.key = key
        self.image = image
        fill.isHidden = isPicture(attachment) && image != nil
        setAccessibilityLabel(attachment.name)
        needsDisplay = true
    }

    func arrived(_ image: NSImage?, for key: String) {
        guard key == self.key else { return }
        self.image = image
        fill.isHidden = image != nil && attachment.map(isPicture) == true
        needsDisplay = true
    }

    private func isPicture(_ attachment: AttachmentRef) -> Bool { attachment.isImage || MediaKind.of(attachment) == .video }

    override func layout() {
        super.layout()
        fill.frame = bounds
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let attachment else { return }
        if isPicture(attachment) {
            defer {
                // A video says so, on its picture.
                if MediaKind.of(attachment) == .video, let mark = Symbol.image("play.fill", size: 16, color: .white) { Symbol.draw(mark, centeredIn: bounds) }
            }
            guard let image else { return }
            // Filled to the square and cut to its rounded corners.
            NSGraphicsContext.saveGraphicsState()
            NSBezierPath(roundedRect: bounds, xRadius: 10, yRadius: 10).addClip()
            image.draw(in: MediaMetrics.filling(image.size, in: bounds), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            NSGraphicsContext.restoreGraphicsState()
            return
        }
        if let icon = Symbol.image("doc", size: 14, color: Theme.t2) {
            Symbol.draw(icon, centeredIn: CGRect(x: 12, y: 0, width: 20, height: bounds.height))
        }
        let x: CGFloat = 12 + 20 + 10
        let nameHeight = Theme.metaLine
        let sizeHeight = max(16, ceil(Theme.capSize * 1.45))
        let name = LineText.string(attachment.name, font: Theme.meta(.medium), color: Theme.t1)
        LineText.draw(name, in: CGRect(x: x, y: 5, width: bounds.width - x - 12, height: nameHeight))
        let size = LineText.string(ByteCountFormatter.string(fromByteCount: Int64(attachment.size), countStyle: .file), font: .systemFont(ofSize: Theme.capSize), color: Theme.t3)
        LineText.draw(size, in: CGRect(x: x, y: bounds.height - 5 - sizeHeight, width: bounds.width - x - 12, height: sizeHeight))
    }

    override func press() { onOpen?() }
    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
}
