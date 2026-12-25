import AppKit
import OrZenKit

final class RoundArrow: PressView {
    var isEnabled = true { didSet { alphaValue = isEnabled ? 1 : 0.3 } }
    private let glass = NSGlassEffectView()
    private let mark = NSImageView()

    init(symbol: String, label: String) {
        super.init(frame: .zero)
        glass.cornerRadius = 20
        glass.tintColor = MediaInk.underGlass
        addSubview(glass)
        mark.image = Symbol.image(symbol, size: 14, weight: .semibold, color: MediaInk.words)
        addSubview(mark)
        setAccessibilityLabel(label)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        glass.frame = bounds
        mark.frame = bounds
    }
    override var canPress: Bool { isEnabled }
}

/// Everything the viewer goes through, small. Only what is on screen, and a little past it, has a
/// tile and asks for its picture, a few at a time.
final class ThumbnailStrip: NSView {
    static let tile: CGFloat = 48
    private static let pitch: CGFloat = tile + 6
    private static let spare = 3
    private static let atOnce = 6
    var onPick: ((Int) -> Void)?
    private let glass = NSGlassEffectView()
    private let scroll = NSScrollView()
    private let content = FlippedView()
    private let context: MediaContext
    private var items: [MediaItem]
    private var selected: Int
    private var tiles: [String: ThumbnailTile] = [:]
    private var loading = 0
    private var placed = false

    init(items: [MediaItem], at index: Int, context: MediaContext) {
        self.items = items
        self.context = context
        selected = index
        super.init(frame: .zero)
        glass.cornerRadius = 20
        addSubview(glass)
        scroll.drawsBackground = false
        scroll.hasHorizontalScroller = false
        scroll.documentView = content
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: scroll.contentView)
        addSubview(scroll)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// More of them, with the one at `index` the one selected already: it stays where it is.
    func show(_ items: [MediaItem], at index: Int) {
        let moved = CGFloat(index - selected) * Self.pitch
        self.items = items
        selected = index
        needsLayout = true
        guard placed else { return }
        let clip = scroll.contentView
        content.frame.size.width = contentWidth
        clip.setBoundsOrigin(CGPoint(x: clip.bounds.minX + moved, y: 0))
        refresh()
    }

    private var contentWidth: CGFloat { CGFloat(items.count) * Self.pitch - 6 }
    var fittingWidth: CGFloat { contentWidth + 20 }

    func select(_ index: Int) {
        guard index != selected, items.indices.contains(index) else { return }
        selected = index
        for (id, tile) in tiles { tile.isCurrent = id == items[index].id }
        let clip = scroll.contentView, x = CGFloat(index) * Self.pitch
        let shown = clip.bounds.minX...clip.bounds.maxX
        let to = x - 60 < shown.lowerBound ? x - 60 : x + Self.tile + 60 > shown.upperBound ? x + Self.tile + 60 - clip.bounds.width : clip.bounds.minX
        guard placed, inside(to) != clip.bounds.minX else { return }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.22
            clip.animator().setBoundsOrigin(CGPoint(x: inside(to), y: 0))
        }
    }

    private func inside(_ x: CGFloat) -> CGFloat { max(0, min(x, contentWidth - scroll.contentView.bounds.width)) }

    override func layout() {
        super.layout()
        glass.frame = bounds
        scroll.frame = bounds.insetBy(dx: 10, dy: 8)
        content.frame = CGRect(x: 0, y: 0, width: contentWidth, height: Self.tile)
        if !placed {
            let clip = scroll.contentView
            clip.setBoundsOrigin(CGPoint(x: inside(CGFloat(selected) * Self.pitch + Self.tile / 2 - clip.bounds.width / 2), y: 0))
            placed = !isHidden && bounds.width > 20
        }
        refresh()
    }

    @objc private func scrolled() { refresh() }

    private func refresh() {
        let shown = scroll.contentView.bounds
        let first = max(0, Int(shown.minX / Self.pitch) - Self.spare), last = min(items.count - 1, Int(shown.maxX / Self.pitch) + Self.spare)
        guard shown.width > 0, first <= last else { return }
        var kept: [String: ThumbnailTile] = [:]
        for index in first...last {
            let item = items[index]
            let tile = tiles.removeValue(forKey: item.id) ?? make(item)
            let frame = CGRect(x: CGFloat(index) * Self.pitch, y: 0, width: Self.tile, height: Self.tile)
            if tile.frame != frame { tile.frame = frame }
            tile.isCurrent = index == selected
            kept[item.id] = tile
        }
        for tile in tiles.values { tile.removeFromSuperview() }
        tiles = kept
        load()
    }

    private func make(_ item: MediaItem) -> ThumbnailTile {
        let tile = ThumbnailTile(item: item)
        tile.action = { [weak self] in
            guard let self, let index = items.firstIndex(where: { $0.id == item.id }) else { return }
            onPick?(index)
        }
        content.addSubview(tile)
        return tile
    }

    func retry() {
        for tile in tiles.values where tile.state == .failed { tile.state = .waiting }
        load()
    }

    private func load() {
        guard loading < Self.atOnce else { return }
        let middle = scroll.contentView.bounds.midX
        let waiting = tiles.values.filter { $0.state == .waiting }.sorted { abs($0.frame.midX - middle) < abs($1.frame.midX - middle) }
        for tile in waiting.prefix(Self.atOnce - loading) {
            loading += 1
            tile.state = .loading
            Task { [weak self, weak tile, item = tile.item, context] in
                let picture = await Thumbnails.load(item, context: context)
                tile?.show(picture)
                self?.loading -= 1
                self?.load()
            }
        }
    }
}

final class ThumbnailTile: PressView {
    enum State { case waiting, loading, failed, done }
    var isCurrent = false { didSet { if isCurrent != oldValue { needsDisplay = true } } }
    let item: MediaItem
    var state = State.waiting
    private var picture: NSImage?

    init(item: MediaItem) {
        self.item = item
        super.init(frame: .zero)
        if case .picture(let image) = item.origin { picture = image }
        picture = picture ?? Thumbnails.kept(item)
        if picture != nil || item.isWeb && item.kind != .image { state = .done }
        setAccessibilityLabel(item.name)
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(_ picture: NSImage?) {
        self.picture = picture
        state = picture == nil ? .failed : .done
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let ring = NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 9, yRadius: 9)
        let path = isCurrent ? NSBezierPath(roundedRect: bounds.insetBy(dx: 4, dy: 4), xRadius: 6, yRadius: 6) : NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 9, yRadius: 9)
        NSGraphicsContext.saveGraphicsState()
        path.addClip()
        MediaInk.tile.setFill()
        bounds.fill()
        if let picture {
            picture.draw(in: MediaMetrics.filling(picture.size, in: bounds), from: .zero, operation: .sourceOver, fraction: isCurrent || hovering ? 1 : 0.62, respectFlipped: true, hints: nil)
        } else if let mark = Symbol.image(item.kind == .pdf ? "doc.richtext" : item.kind == .video ? "play.fill" : "photo", size: 14, color: MediaInk.mark) {
            Symbol.draw(mark, centeredIn: bounds)
        }
        NSGraphicsContext.restoreGraphicsState()
        if isCurrent {
            MediaInk.ring.setStroke()
            ring.lineWidth = 2
            ring.stroke()
        }
    }
}
