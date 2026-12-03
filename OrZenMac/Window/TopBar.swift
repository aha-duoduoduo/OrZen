import AppKit

/// The window's top row, drawn by the app over every column: the open conversation's title over
/// the detail with the sidebar's switch before it, the cards' switch on the right.
/// Search and a new conversation are symbols in the sidebar's top row. The system toolbar stays empty and
/// only gives the title bar its height. In full screen the window's buttons leave and the sidebar's
/// switch takes the window's edge, as the cards' switch does on the right.
@MainActor
final class TopBar: NSView {
    var onSidebar: (() -> Void)? { get { sidebar.action } set { sidebar.action = newValue } }
    var onAgents: (() -> Void)? { get { agents.action } set { agents.action = newValue } }
    var onTiles: (() -> Void)? { get { tiles.action } set { tiles.action = newValue } }
    /// Where the detail column starts; the title stays over it.
    var detailLeft: CGFloat = 0 { didSet { if detailLeft != oldValue { needsLayout = true } } }
    /// Where the conversation's column ends: at the window's edge, or where the cards cover it.
    var detailRight: CGFloat = .infinity { didSet { if detailRight != oldValue { needsLayout = true } } }
    /// Where the row's first button may start: past the window's buttons, or at the edge when they
    /// are gone. Set through `animator()`, the switch slides aside as they come and back as they go.
    @objc dynamic var leading = TopBar.leading(windowButtons: true) { didSet { if leading != oldValue { needsLayout = true } } }
    /// The last button's box from the window's right edge, so that its symbol is as far from that
    /// edge as the row's first thing is from the left one: the window's buttons, or in full screen
    /// the sidebar's mark. Animated as `leading` is.
    @objc dynamic var trailingInset = TopBar.trailing(windowButtons: true) { didSet { if trailingInset != oldValue { needsLayout = true } } }

    /// The sidebar as a filled left pane in a frame, as the user chose (2026-11-11); at 13 points it
    /// draws about 14 across, as the sidebar's symbols beside it (`SidebarTop`).
    private let sidebar = BarButton(symbol: "rectangle.leftthird.inset.filled", label: String(localized: "侧栏"), help: String(localized: "显示或隐藏侧栏（⌃⌘S）"), symbolSize: 13)
    private let agents = BarButton(image: CardsIcon.image, label: String(localized: "卡片"), help: String(localized: "显示或隐藏卡片（⌥⌘I）"))
    /// Before the cards' switch while they show: all of them at once, or stacked again.
    private let tiles = BarButton(symbol: "square.grid.2x2", label: String(localized: "平铺卡片"), help: String(localized: "平铺卡片"), symbolSize: 13)
    /// The conversation's own controls, before the cards' switch: where it runs, its permission,
    /// its context (the composer's `topControls`).
    var trailing: ConversationControls? {
        didSet {
            oldValue?.removeFromSuperview()
            if let trailing { addSubview(trailing) }
            needsLayout = true
        }
    }
    /// The sidebar's size for the same title, heavier. The row's one gray, the symbols' and the
    /// project's at its other end: the title stands out by its size and weight, not by being
    /// brighter than everything beside it (2026-11-11).
    /// Both follow the text's size, as the controls at the row's other end do.
    private static var titleFont: NSFont { Theme.ui(.medium) }
    private static var subtitleFont: NSFont { .systemFont(ofSize: Theme.capSize) }
    private let titleLine = TitleLine(font: TopBar.titleFont, color: Theme.t2)
    /// The conversation whose title shows: another one's shows at once.
    private var titled: String?
    private let subtitleLabel = NSTextField(labelWithString: "")
    /// The text's size as it changes, over the column's middle; the title gives it room.
    private let zoom = ZoomHUD()

    /// Past the window's buttons, where the toolbar put its first item.
    private static let afterWindowButtons: CGFloat = 96
    /// The buttons from the window's edges.
    private static let edge: CGFloat = 10
    /// The sidebar's switch from the detail column's edge.
    private static let switchInset: CGFloat = 6

    override init(frame: NSRect) {
        super.init(frame: frame)
        subtitleLabel.font = Self.subtitleFont
        subtitleLabel.textColor = Theme.t3
        subtitleLabel.lineBreakMode = .byTruncatingTail
        subtitleLabel.cell?.truncatesLastVisibleLine = true
        tiles.isHidden = true
        for view in [sidebar, agents, tiles, titleLine, subtitleLabel, zoom] as [NSView] { addSubview(view) }
        zoom.onShown = { [weak self] in self?.needsLayout = true }
        zoom.onReset = { [weak self] in
            FontScale.shared.reset()
            self?.showZoom()
        }
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func fontScaleChanged() {
        titleLine.setFont(Self.titleFont)
        subtitleLabel.font = Self.subtitleFont
        trailing?.changed()
        needsLayout = true
    }

    override var isFlipped: Bool { true }

    /// The size chosen, for a moment.
    func showZoom() {
        zoom.show(percent: FontScale.shared.percentText, canReset: !FontScale.shared.isDefault)
    }

    static func leading(windowButtons: Bool) -> CGFloat { windowButtons ? afterWindowButtons : edge }
    /// The window's buttons start 19 points in, the sidebar's mark 24.5; the cards' symbol is 6.7 inside its box.
    static func trailing(windowButtons: Bool) -> CGFloat { windowButtons ? 13 : 18 }

    override class func defaultAnimation(forKey key: NSAnimatablePropertyKey) -> Any? {
        key == "leading" || key == "trailingInset" ? CABasicAnimation() : super.defaultAnimation(forKey: key)
    }

    /// The tiles' switch shows while the cards do, lit while they are laid out.
    func showTiles(_ shown: Bool, on: Bool) {
        tiles.isOn = on
        guard tiles.isHidden == shown else { return }
        tiles.isHidden = !shown
        needsLayout = true
    }

    /// `conversation`: whose title it is. A title a model wrote (`generated`) replacing another of
    /// the same conversation comes in out of a blur, as it does in the sidebar.
    func show(title: String, subtitle: String, conversation: String?, generated: Bool) {
        let same = titleLine.text == title
        titleLine.show(title, revealing: generated && conversation != nil && conversation == titled)
        titled = conversation
        guard subtitleLabel.stringValue != subtitle else { return }
        // A line coming under the same title, or going, as a machine goes away and comes back:
        // the title moves over a moment and the line fades in. Another conversation shows at once.
        let turns = same && window != nil && subtitleLabel.stringValue.isEmpty != subtitle.isEmpty
        subtitleLabel.stringValue = subtitle
        needsLayout = true
        guard turns else { return }
        if !subtitle.isEmpty { subtitleLabel.alphaValue = 0 }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.2
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            context.allowsImplicitAnimation = true
            layoutSubtreeIfNeeded()
            subtitleLabel.animator().alphaValue = 1
        }
    }

    override func layout() {
        super.layout()
        let middle = Theme.topBar / 2
        // Every button of the row in the one box, the sidebar's too (`SidebarTop`), 30 points
        // from one symbol's middle to the next.
        let size = SidebarTop.box, pitch = SidebarTop.pitch
        // Over the conversation's column at its edge, or where the row starts while the sidebar
        // is hidden; the title follows it.
        sidebar.frame = CGRect(x: max(detailLeft + Self.switchInset, leading), y: middle - size / 2, width: size, height: size)
        agents.frame = CGRect(x: bounds.width - trailingInset - size, y: middle - size / 2, width: size, height: size)
        let left = sidebar.frame.maxX + 6
        tiles.frame = agents.frame.offsetBy(dx: -pitch, dy: 0)
        var end = (tiles.isHidden ? agents.frame.minX : tiles.frame.minX) - (pitch - size)
        if let trailing {
            let width = min(trailing.fittingWidth, max(0, end - left - 120))
            trailing.frame = CGRect(x: end - width, y: 0, width: width, height: Theme.topBar)
            end = trailing.frame.minX
        }
        if zoom.isShown {
            // Over the column's middle, between the title's start and the controls.
            let width = zoom.fittingWidth
            let middleX = (max(detailLeft, 0) + min(detailRight, bounds.width)) / 2
            let x = min(max(middleX - width / 2, left + 120), end - 12 - width)
            zoom.frame = CGRect(x: round(x), y: round(middle - ZoomHUD.height / 2), width: width, height: ZoomHUD.height)
            end = zoom.frame.minX
        }
        let width = max(0, end - 12 - left)
        let hasSubtitle = !subtitleLabel.stringValue.isEmpty
        subtitleLabel.isHidden = !hasSubtitle
        let titleHeight = titleLine.lineHeight
        let subtitleHeight = hasSubtitle ? ceil(subtitleLabel.intrinsicContentSize.height) : 0
        let top = floor(middle - (titleHeight + subtitleHeight) / 2)
        // The words 2 points in, as a label's are, the subtitle's under them.
        let words = CGRect(x: left + 2, y: top, width: max(0, width - 4), height: titleHeight)
        titleLine.frame = words.insetBy(dx: -TitleLine.margin, dy: -TitleLine.margin)
        subtitleLabel.frame = CGRect(x: left, y: top + titleHeight, width: width, height: subtitleHeight)
    }

    /// Only the buttons take clicks; the rest of the row lets them through, to the title bar
    /// (which moves the window) and the columns under it.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        if let trailing, let hit, hit !== trailing, hit.isDescendant(of: trailing) { return hit }
        if let hit, hit !== zoom, hit.isDescendant(of: zoom) { return hit }
        return hit is BarButton ? hit : nil
    }
}

/// The cards' switch: a card with two more behind it, up and to the right, as the cards lie.
/// About 14.5 points across, as the row's other symbols; the cards behind fainter by shares of
/// the color's own strength. Drawn from the back, each stroke taking the place of what it
/// crosses: laid over one another, see-through strokes left bright spots where they met.
enum CardsIcon {
    static func image(_ color: NSColor) -> NSImage {
        NSImage(size: NSSize(width: 16, height: 16), flipped: true) { _ in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            let radius: CGFloat = 2
            let step: CGFloat = 2.2
            let front = CGRect(x: 1.3, y: 6, width: 9, height: 8.5)
            context.setBlendMode(.copy)
            context.setLineWidth(1.2)
            context.setLineCap(.round)
            // Of each card behind, the edges that show past the one in front of it.
            for depth in [2, 1] {
                let before = front.offsetBy(dx: step * CGFloat(depth - 1), dy: -step * CGFloat(depth - 1))
                let back = front.offsetBy(dx: step * CGFloat(depth), dy: -step * CGFloat(depth))
                let edge = CGMutablePath()
                edge.move(to: CGPoint(x: back.minX, y: before.minY))
                edge.addLine(to: CGPoint(x: back.minX, y: back.minY + radius))
                edge.addArc(tangent1End: CGPoint(x: back.minX, y: back.minY), tangent2End: CGPoint(x: back.minX + radius, y: back.minY), radius: radius)
                edge.addLine(to: CGPoint(x: back.maxX - radius, y: back.minY))
                edge.addArc(tangent1End: CGPoint(x: back.maxX, y: back.minY), tangent2End: CGPoint(x: back.maxX, y: back.minY + radius), radius: radius)
                edge.addLine(to: CGPoint(x: back.maxX, y: back.maxY - radius))
                edge.addArc(tangent1End: CGPoint(x: back.maxX, y: back.maxY), tangent2End: CGPoint(x: back.maxX - radius, y: back.maxY), radius: radius)
                edge.addLine(to: CGPoint(x: before.maxX, y: back.maxY))
                context.addPath(edge)
                context.setStrokeColor(color.withAlphaComponent(color.alphaComponent * (depth == 1 ? 0.8 : 0.55)).cgColor)
                context.strokePath()
            }
            context.addPath(CGPath(roundedRect: front, cornerWidth: radius, cornerHeight: radius, transform: nil))
            context.setStrokeColor(color.cgColor)
            context.strokePath()
            return true
        }
    }
}
