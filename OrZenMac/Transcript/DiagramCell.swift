import AppKit
import OrZenKit

/// A Mermaid diagram (`DiagramMetrics`): a box like a code block's with its name and the copy
/// button, the picture under them in tiles (`DiagramTiles`), scrolled sideways when it is wider
/// than the box. The row is its final height from the start. Clicked, it opens in the media viewer.
final class DiagramCell: TranscriptCell, MediaRow {
    var onOpen: (() -> Void)?
    var onMenu: (() -> NSMenu?)?

    private let box = FillView(fill: Theme.raise, radius: Theme.codeRadius)
    private let language = NSTextField(labelWithString: DiagramMetrics.language)
    private let copy = CodeCopyButton()
    private let scroll = SidewaysScrollView()
    private let canvas = DiagramCanvas()
    private var size = CGSize.zero
    private var text = ""
    /// The transcript's clip view, whose scrolling brings tiles near the screen.
    private weak var watched: NSClipView?
    private(set) var mediaId = ""

    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(box)
        language.textColor = Theme.t3
        box.addSubview(language)
        scroll.drawsBackground = false
        scroll.clipsToBounds = true
        scroll.hasHorizontalScroller = true
        scroll.hasVerticalScroller = false
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.horizontalScrollElasticity = .allowed
        scroll.verticalScrollElasticity = .none
        scroll.wantsLayer = true
        scroll.documentView = canvas
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(scrolledSideways), name: NSView.boundsDidChangeNotification,
                                               object: scroll.contentView)
        box.addSubview(scroll)
        box.addSubview(copy)
        canvas.onClick = { [weak self] in self?.onOpen?() }
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ text: String, size: CGSize, mediaId: String) {
        if text != self.text { scroll.contentView.scroll(to: .zero) }
        self.text = text
        self.size = size
        self.mediaId = mediaId
        copy.text = text
        language.font = .systemFont(ofSize: Theme.capSize)
        setAccessibilityLabel(DiagramMetrics.language)
        setAccessibilityValue(text)
        needsLayout = true
    }

    private var dark: Bool { effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua }

    /// The tiles near the screen, in the appearance now.
    @objc private func refresh() {
        guard !text.isEmpty, window != nil else { return }
        canvas.tiles.show(text, size: size, frame: canvas.picture, dark: dark, scale: window?.backingScaleFactor ?? 2, seen: canvas.visibleRect)
    }

    /// A row scrolled away lets its tiles go; shown again, it takes them from the store.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        let clip = window == nil ? nil : enclosingScrollView?.contentView
        if clip !== watched {
            if let watched { NotificationCenter.default.removeObserver(self, name: NSView.boundsDidChangeNotification, object: watched) }
            if let clip {
                clip.postsBoundsChangedNotifications = true
                NotificationCenter.default.addObserver(self, selector: #selector(refresh), name: NSView.boundsDidChangeNotification, object: clip)
            }
            watched = clip
        }
        if window == nil { canvas.tiles.clear() } else { refresh() }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refresh()
    }

    func frame(ofMedia id: String) -> CGRect? {
        guard id == mediaId else { return nil }
        return canvas.convert(canvas.picture, to: self)
    }

    override func layout() {
        super.layout()
        box.frame = column
        let header = DiagramMetrics.header, padding = CodeMetrics.padding
        let langHeight = max((16 * Theme.fontScale).rounded(), ceil(language.intrinsicContentSize.height))
        language.frame = CGRect(x: 16, y: floor((header - langHeight) / 2), width: column.width - 64, height: langHeight)
        let target = CodeMetrics.copyTarget
        copy.frame = CGRect(x: column.width - target, y: floor((header - target) / 2), width: target, height: target)
        let shown = DiagramMetrics.shown(size, column: column.width)
        let room = DiagramMetrics.room(column.width)
        scroll.frame = CGRect(x: padding, y: header, width: room, height: shown.height)
        let width = max(room, shown.width)
        canvas.frame = CGRect(x: 0, y: 0, width: width, height: shown.height)
        canvas.picture = CGRect(x: floor((width - shown.width) / 2), y: 0, width: shown.width, height: shown.height)
        updateEdges()
        refresh()
    }

    @objc private func scrolledSideways() {
        updateEdges()
        refresh()
    }

    private func updateEdges() {
        guard let layer = scroll.layer else { return }
        let mask = (layer.mask as? CAGradientLayer) ?? CAGradientLayer()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        guard CodeMetrics.fadeEdges(mask, width: scroll.bounds.width, codeWidth: canvas.picture.width, scrolled: scroll.contentView.bounds.minX) else {
            if layer.mask != nil { layer.mask = nil }
            return
        }
        mask.frame = layer.bounds
        layer.mask = mask
    }

    override func menu(for event: NSEvent) -> NSMenu? { onMenu?() ?? super.menu(for: event) }

    override func accessibilityPerformPress() -> Bool {
        onOpen?()
        return true
    }
}

/// What the picture is drawn on: its tiles' layer, where the picture's box is.
private final class DiagramCanvas: NSView {
    var onClick: (() -> Void)?
    var picture = CGRect.zero
    let tiles = DiagramTiles()
    override var isFlipped: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.addSublayer(tiles.layer)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func mouseDown(with event: NSEvent) {
        if picture.contains(convert(event.locationInWindow, from: nil)) { onClick?() } else { super.mouseDown(with: event) }
    }

    override func resetCursorRects() { addCursorRect(picture, cursor: .pointingHand) }
}
