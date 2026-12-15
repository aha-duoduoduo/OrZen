import AppKit
import OrZenKit

/// A round button of glass at the side of the viewer, faint when there is nothing that way.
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

/// Everything the viewer goes through, small, along its foot, the current one marked.
final class ThumbnailStrip: NSView {
    static let tile: CGFloat = 48
    var onPick: ((Int) -> Void)?
    private let glass = NSGlassEffectView()
    private let scroll = NSScrollView()
    private let content = FlippedView()
    private var tiles: [ThumbnailTile] = []
    private let context: MediaContext
    private var selected = 0

    init(items: [MediaItem], context: MediaContext) {
        self.context = context
        super.init(frame: .zero)
        glass.cornerRadius = 20
        addSubview(glass)
        scroll.drawsBackground = false
        scroll.hasHorizontalScroller = false
        scroll.documentView = content
        addSubview(scroll)
        show(items)
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(_ items: [MediaItem]) {
        let before = Dictionary(tiles.map { ($0.item.id, $0) }, uniquingKeysWith: { first, _ in first })
        let kept = Set(items.map(\.id))
        for tile in tiles where !kept.contains(tile.item.id) { tile.removeFromSuperview() }
        tiles = []
        for (index, item) in items.enumerated() {
            let tile = before[item.id] ?? ThumbnailTile(item: item)
            tile.action = { [weak self] in self?.onPick?(index) }
            tiles.append(tile)
            if tile.superview == nil { content.addSubview(tile) }
        }
        needsLayout = true
    }

    var fittingWidth: CGFloat { CGFloat(tiles.count) * (Self.tile + 6) - 6 + 20 }

    func select(_ index: Int) {
        selected = index
        for (at, tile) in tiles.enumerated() {
            tile.isCurrent = at == index
            if abs(at - index) <= 8 { tile.load(context: context) }
        }
        guard tiles.indices.contains(index) else { return }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.22
            context.allowsImplicitAnimation = true
            tiles[index].scrollToVisible(tiles[index].bounds.insetBy(dx: -60, dy: 0))
        }
    }

    override func layout() {
        super.layout()
        glass.frame = bounds
        scroll.frame = bounds.insetBy(dx: 10, dy: 8)
        content.frame = CGRect(x: 0, y: 0, width: fittingWidth - 20, height: Self.tile)
        for (index, tile) in tiles.enumerated() {
            tile.frame = CGRect(x: CGFloat(index) * (Self.tile + 6), y: 0, width: Self.tile, height: Self.tile)
        }
    }
}

final class ThumbnailTile: PressView {
    var isCurrent = false { didSet { if isCurrent != oldValue { needsDisplay = true } } }
    let item: MediaItem
    private var picture: NSImage?
    private var asked = false

    init(item: MediaItem) {
        self.item = item
        super.init(frame: .zero)
        if case .picture(let image) = item.origin { picture = image }
        picture = picture ?? ImageStore.shared.image(key)
        setAccessibilityLabel(item.name)
    }
    required init?(coder: NSCoder) { fatalError() }

    private var key: String { item.kind == .image ? item.id : item.posterKey }

    func load(context: MediaContext) {
        guard !asked, picture == nil, !item.isWeb || item.kind == .image else { return }
        asked = true
        ImageStore.shared.request(key, fetch: item.kind == .image ? context.bytes(item) : context.poster(item)) { [weak self] in
            guard let self else { return }
            self.picture = ImageStore.shared.image(self.key)
            self.needsDisplay = true
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        // The current one's ring stands clear of its picture, which may be as white as the ring.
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
