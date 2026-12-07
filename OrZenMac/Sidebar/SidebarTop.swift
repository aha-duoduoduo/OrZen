import AppKit
import OrZenKit

/// The sidebar's top (the user's, 2026-11-30): the OrZen mark in the middle, under the window's
/// buttons' row, which a click turns from the list by project to the list by time and back, as a
/// pull at the list's top does (`SidebarPull`); beside it, their feet on the mark's, the machine the
/// list shows at the left, and settings, search and a new conversation at the right, in 28-point
/// boxes 30 points apart (`placeSymbols`). They look one size: each symbol's point size is chosen so its ink is about
/// 14 points across, the plus a little more (`size(of:)`). The buttons show only while the pointer
/// is over the sidebar (`showButtons`), fading in and out; the mark stays.
@MainActor
final class SidebarTop: NSView {
    let mark = MarkButton()
    let device = DeviceButton()
    let settings = BarButton(symbol: StepSymbols.settings, label: String(localized: "设置"), help: String(localized: "设置（⌘,）"), symbolSize: SidebarTop.size(of: StepSymbols.settings))
    let search = BarButton(symbol: StepSymbols.name(.search), label: String(localized: "搜索"), help: String(localized: "搜索（⌘K）"), symbolSize: SidebarTop.size(of: StepSymbols.name(.search)))
    let compose = BarButton(symbol: StepSymbols.newConversation, label: String(localized: "新对话"), help: String(localized: "新对话（⌘N）"), symbolSize: SidebarTop.size(of: StepSymbols.newConversation), weight: .light)
    /// The point size that draws a symbol about 14 points across, as measured on macOS 27.
    static func size(of symbol: String) -> CGFloat {
        switch symbol {
        case StepSymbols.name(.search): 15
        // Thin and open, the plus drew 11.5 across at 14 and read small; at 18 it draws 14.5,
        // as the glass does, and light, its strokes 1.25 as the glass's (regular drew 1.5, too
        // heavy: the user's, 11-30). The gear, solid all round, drew 15.5 at 14 (measured 11-30).
        case StepSymbols.newConversation: 18
        case StepSymbols.settings: 13
        default: 14
        }
    }
    static let box: CGFloat = 28
    /// From one symbol's middle to the next.
    static let pitch: CGFloat = 30
    /// The mark's middle, measured from the top of the sidebar panel in full screen.
    static let markMiddle: CGFloat = 36
    /// In a window, center the host name between the window buttons and the first list title
    /// without moving the list. Measured at the visible edges with “Mac” and “协调”, the gaps
    /// are both about 19 points (2026-12-03).
    static let windowedDrop: CGFloat = 8.5
    static func rowDrop(windowButtons: Bool) -> CGFloat { windowButtons ? windowedDrop : 0 }
    /// The buttons' middle in full screen: their symbols end where the mark does (the user's,
    /// 2026-11-30: under it they took a row of their own). The symbols' ink, 14.5 tall, sits half
    /// a point low in their boxes (measured on macOS 27).
    static let buttonsMiddle: CGFloat = markMiddle + MarkButton.markSize / 2 - 8
    /// The machine's symbol and name end 1.5 points higher in their box than the symbols do.
    static let deviceDrop: CGFloat = 1.5
    /// The top's height in full screen: the buttons and 4 points under them, where the list starts
    /// and fades out.
    static let height: CGFloat = buttonsMiddle + box / 2 + 4
    /// Tall enough to hold the row in a window too, without resizing during the transition.
    static let frameHeight: CGFloat = height + windowedDrop
    /// Between the mark's drawing and the name beside it.
    static let markGap: CGFloat = 8
    /// How wide the drawings are, measured on macOS 27 (2026-12-07): the mark 19 of its 20, the gear
    /// and the magnifying glass 14.5, the plus 14.
    static let markInk: CGFloat = 19
    static let symbolInk: CGFloat = 14.5
    static let composeInk: CGFloat = 14
    /// The machine's symbol over the rows' marks.
    static let edge = SidebarCell.inset + 8 + Theme.iconSize / 2 - box / 2
    /// Down from the full-screen place while the window's buttons show; animated with the
    /// full-screen transition, as `TopBar.leading` is.
    @objc dynamic var rowDrop = SidebarTop.rowDrop(windowButtons: true) {
        didSet { if rowDrop != oldValue { needsLayout = true } }
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        for view in [mark, device, settings, search, compose] as [NSView] { addSubview(view) }
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override class func defaultAnimation(forKey key: NSAnimatablePropertyKey) -> Any? {
        key == "rowDrop" ? CABasicAnimation() : super.defaultAnimation(forKey: key)
    }

    /// Only the mark and the buttons take clicks; the rest lets them through to the title bar and
    /// the list under the lower edge.
    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        return hit === self ? nil : hit
    }

    override func layout() {
        super.layout()
        let markMiddle = Self.markMiddle + rowDrop, buttonsMiddle = Self.buttonsMiddle + rowDrop
        let box = Self.box, size = MarkButton.size
        mark.frame = CGRect(x: ((bounds.width - size) / 2).rounded(), y: markMiddle - size / 2, width: size, height: size)
        let markLeft = mark.frame.midX - MarkButton.markSize / 2
        // The new conversation's symbol over the rows' state column, the others before it.
        compose.frame = CGRect(x: bounds.width - SidebarCell.inset - 8 - Theme.iconSize / 2 - box / 2, y: buttonsMiddle - box / 2, width: box, height: box)
        placeSymbols(after: mark.frame.midX + Self.markInk / 2)
        // The machine's name up to the mark, its end fading out there.
        device.room = markLeft - Self.markGap - Self.edge
        device.frame = CGRect(x: Self.edge, y: buttonsMiddle - box / 2 + Self.deviceDrop, width: device.width, height: box)
        // In a window the row is 8.5 lower: on a screen at 1x, half a pixel, and the name and the
        // mark were drawn blurred (macOS 26, 2026-12-07). On whole pixels of the screen it is on.
        for view in [mark, device, settings, search, compose] as [NSView] {
            view.frame = backingAlignedRect(view.frame, options: .alignAllEdgesNearest)
        }
    }

    /// Settings and search before the new conversation, 30 points apart, which leaves 15.5 between
    /// their drawings; what is left goes between the mark and the gear. When that would be less than
    /// 15.5 (a sidebar under about 239 points), the three gaps are shared evenly instead, 12.5 at its
    /// narrowest (the user's, 2026-12-07: until then the gear closed in to 8 from the mark, the other
    /// gaps staying 15.5, and they read uneven).
    private func placeSymbols(after markEnd: CGFloat) {
        let ink = Self.symbolInk, end = compose.frame.midX - Self.composeInk / 2
        let even = (end - markEnd - ink * 2) / 3
        guard even < Self.pitch - ink else {
            search.frame = compose.frame.offsetBy(dx: -Self.pitch, dy: 0)
            settings.frame = search.frame.offsetBy(dx: -Self.pitch, dy: 0)
            return
        }
        let gear = markEnd + even + ink / 2
        settings.frame = compose.frame.offsetBy(dx: gear - compose.frame.midX, dy: 0)
        search.frame = settings.frame.offsetBy(dx: ink + even, dy: 0)
    }

    /// Whether the buttons show: while the pointer is over the sidebar, or the machines' menu is
    /// open or the wheel goes through them. The machine's stays while another machine waits for you,
    /// and settings while an update does, their dots saying so.
    func showButtons(_ show: Bool, animated: Bool) {
        for view in [device, settings, search, compose] as [NSView] {
            let alpha: CGFloat = show || (view === device && device.isFlagged) || (view === settings && settings.badged) ? 1 : 0
            guard view.alphaValue != alpha else { continue }
            if animated {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = show ? 0.2 : 0.3
                    context.timingFunction = CAMediaTimingFunction(name: show ? .easeOut : .easeInEaseOut)
                    view.animator().alphaValue = alpha
                }
            } else {
                view.alphaValue = alpha
            }
        }
    }
}

/// The mark as a button: quieter at rest, bright under the pointer; a click turns the list's
/// order, the mark turning half a turn with it.
@MainActor
final class MarkButton: PressView {
    /// The box the pointer finds it in.
    static let size: CGFloat = 36
    /// The mark itself, a little over the bar's symbols: a filled drawing weighs more.
    static let markSize: CGFloat = 20
    let mark = SidebarMark()

    override init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(mark)
        setAccessibilityLabel(String(localized: "排序"))
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    /// The order shown, as its name under the pointer.
    var order = ListOrder.projects {
        didSet {
            let name = order == .projects ? String(localized: "sort.projects", defaultValue: "项目") : String(localized: "sort.conversations", defaultValue: "对话")
            toolTip = name
            setAccessibilityValue(name)
        }
    }

    override func layout() {
        super.layout()
        let side = Self.markSize
        mark.frame = CGRect(x: (bounds.width - side) / 2, y: (bounds.height - side) / 2, width: side, height: side)
    }

    override func hoverChanged() { mark.lit = hovering }
}

/// The machine the list shows, as the phone's menu names it: its symbol (all of them stacked, or the
/// machine's own) and its name. A click (`action`) opens the machines as a menu; the wheel or a sideways
/// swipe over it goes from one to the next, the name rolling or sliding with it, and the list
/// follows once it rests.
@MainActor
final class DeviceButton: PressView {
    /// A machine chosen, or all of them (nil).
    var onPick: ((String?) -> Void)?
    /// Another machine than the one shown waits for you: its dot shows.
    var isFlagged: Bool { !dot.isHidden }
    var onFlag: (() -> Void)?
    /// The wheel or a swipe going from one machine to the next, not yet resting.
    var isStepping: Bool { applyTimer != nil }
    /// The wheel has rested on a machine.
    var onRest: (() -> Void)?
    /// How wide it may grow, up to the symbols beside it.
    var room: CGFloat = 0 { didSet { if room != oldValue { fit() } } }
    /// Its width: the symbol's box and the name's.
    private(set) var width: CGFloat = SidebarTop.box

    private struct Place: Equatable {
        var id: String?
        var name: String
        var symbol: String
        var away: Bool
    }
    private var places: [Place] = []
    /// The place shown: ahead of the list while the wheel turns.
    private var index = 0
    private var scope: String?
    private let names = FlippedView()
    private var label: NSTextField?
    private let dot = CALayer()
    private var applyTimer: Timer?
    private var travel: CGFloat = 0
    private var travelAxis: Axis = .y
    private enum Axis { case x, y }
    /// A swipe goes one machine over for this many points.
    private static let stride: CGFloat = 36
    /// The name starts a few points past the symbol, as a title follows its symbol.
    private static let nameX: CGFloat = 26

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        names.wantsLayer = true
        names.layer?.masksToBounds = true
        addSubview(names)
        dot.cornerRadius = 2.5
        dot.isHidden = true
        layer?.addSublayer(dot)
        setAccessibilityLabel(String(localized: "主机"))
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// The name is made again, at the size now.
    @objc private func fontScaleChanged() {
        guard places.indices.contains(index) else { return }
        setName(axis: nil, direction: 0)
    }

    override var isFlipped: Bool { true }

    /// The machines, the one the list shows, and whether one it leaves out waits for you.
    func update(hosts: [HostModel], scope: String?) {
        isHidden = hosts.isEmpty
        let all = hosts.count > 1 ? [Place(id: nil, name: String(localized: "全部"), symbol: StepSymbols.allMachines, away: false)] : []
        let next = all + hosts.map { Place(id: $0.id, name: $0.name, symbol: $0.machineSymbol, away: $0.isOffline) }
        let changed = next != places || scope != self.scope
        places = next
        self.scope = scope
        let flagged = scope != nil && hosts.contains { $0.id != scope && $0.sidebar.counts.waiting > 0 }
        if flagged != isFlagged {
            dot.isHidden = !flagged
            onFlag?()
        }
        guard changed, applyTimer == nil, !places.isEmpty else { return }
        index = places.firstIndex { $0.id == scope } ?? 0
        setName(axis: nil, direction: 0)
    }

    override func draw(_ dirtyRect: NSRect) {
        if hovering {
            Theme.hover.setFill()
            NSBezierPath(roundedRect: bounds, xRadius: Theme.fillRadius(bounds.height), yRadius: Theme.fillRadius(bounds.height)).fill()
        }
        guard places.indices.contains(index) else { return }
        let place = places[index]
        let color = hovering ? Theme.t1 : place.away ? Theme.t3 : Theme.t2
        let box = CGRect(x: 0, y: 0, width: SidebarTop.box, height: bounds.height)
        if let image = Self.image(place.symbol, color: color) { Symbol.draw(image, centeredIn: box) }
    }

    /// A machine's symbol about 14 points across; this Mac as the line drawing the rows have
    /// (`Glyph.laptop`), the system's laptop filling its screen.
    private static func image(_ symbol: String, color: NSColor) -> NSImage? {
        guard symbol == "laptopcomputer" else { return Symbol.image(symbol, size: 13, color: color) }
        return laptop(color)
    }

    private static func laptop(_ color: NSColor) -> NSImage {
        let side: CGFloat = 16
        return NSImage(size: NSSize(width: side, height: side), flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else { return false }
            // In the color itself: drawn quiet and colored over, its gray's alpha and the color's
            // multiplied, it was fainter than the symbols beside it (the user's, 2026-11-30).
            GlyphDrawing.draw(.laptop, in: context, size: side, color: color)
            return true
        }
    }

    /// The same symbol in the machines' menu, which colors it as its titles.
    static func menuImage(_ symbol: String) -> NSImage? {
        let image = symbol == "laptopcomputer" ? laptop(.black)
            : NSImage(systemSymbolName: symbol, accessibilityDescription: nil)?.withSymbolConfiguration(.init(pointSize: 13, weight: .regular))
        image?.isTemplate = true
        return image
    }

    override func hoverChanged() {
        needsDisplay = true
        label?.textColor = labelColor
    }

    private var labelColor: NSColor {
        hovering ? Theme.t1 : places.indices.contains(index) && places[index].away ? Theme.t3 : Theme.t2
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        // On the symbol's corner, as a badge.
        dot.frame = CGRect(x: SidebarTop.box - 9, y: 4, width: 5, height: 5)
        effectiveAppearance.performAsCurrentDrawingAppearance { dot.backgroundColor = Theme.warm.cgColor }
        CATransaction.commit()
        names.frame = CGRect(x: Self.nameX, y: 0, width: max(0, bounds.width - Self.nameX - 8), height: bounds.height)
        for name in names.subviews { name.frame.origin.y = ((bounds.height - name.frame.height) / 2).rounded() }
    }

    /// As wide as the name it shows, up to its room, the end fading out when it is cut.
    private func fit() {
        let nameWidth = ceil(label?.fittingSize.width ?? 0)
        let next = min(room, Self.nameX + nameWidth + 8)
        if next != width {
            width = max(SidebarTop.box, next)
            superview?.needsLayout = true
        }
        let shown = width - Self.nameX - 8
        if shown > 0, shown < nameWidth - 0.5 {
            let fade = (names.layer?.mask as? CAGradientLayer) ?? CAGradientLayer()
            fade.colors = [NSColor.black.cgColor, NSColor.black.cgColor, NSColor.clear.cgColor]
            fade.startPoint = CGPoint(x: 0, y: 0.5)
            fade.endPoint = CGPoint(x: 1, y: 0.5)
            fade.frame = CGRect(x: 0, y: 0, width: shown, height: SidebarTop.box)
            fade.locations = [0, NSNumber(value: Double((shown - min(14, shown * 0.4)) / shown)), 1]
            names.layer?.mask = fade
        } else {
            names.layer?.mask = nil
        }
    }

    private func makeLabel(_ place: Place) -> NSTextField {
        let label = NSTextField(labelWithString: place.name)
        label.font = Theme.meta(.medium)
        label.lineBreakMode = .byClipping
        label.wantsLayer = true
        label.sizeToFit()
        return label
    }

    /// The name of the place at `index`: in at once, or rolled up and down by the wheel and slid
    /// sideways by a swipe, the next one coming from below or the right.
    private func setName(axis: Axis?, direction: CGFloat) {
        let old = label
        let next = makeLabel(places[index])
        label = next
        next.textColor = labelColor
        let y = ((SidebarTop.box - next.frame.height) / 2).rounded()
        names.addSubview(next)
        setAccessibilityValue(places[index].name)
        needsDisplay = true
        fit()
        guard let old, let axis else {
            old?.removeFromSuperview()
            next.frame.origin = NSPoint(x: 0, y: y)
            return
        }
        let shift = axis == .y ? NSPoint(x: 0, y: 13 * direction) : NSPoint(x: 22 * direction, y: 0)
        next.frame.origin = NSPoint(x: shift.x, y: y + shift.y)
        next.alphaValue = 0
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.24
            context.timingFunction = CAMediaTimingFunction(controlPoints: 0.3, 0.7, 0.2, 1)
            next.animator().setFrameOrigin(NSPoint(x: 0, y: y))
            next.animator().alphaValue = 1
            old.animator().setFrameOrigin(NSPoint(x: -shift.x, y: old.frame.minY - shift.y))
            old.animator().alphaValue = 0
        } completionHandler: {
            MainActor.assumeIsolated { old.removeFromSuperview() }
        }
    }

    // MARK: Going from one machine to the next

    /// A wheel's notch goes one machine over; a trackpad's or the mouse's surface, one for each
    /// stretch of the swipe, along the way it mostly moves. What the fingers fling after they lift
    /// goes nowhere. Content moving up or left brings the next machine, as a list would.
    override func scrollWheel(with event: NSEvent) {
        guard places.count > 1, event.momentumPhase.isEmpty else { return }
        let axis: Axis = abs(event.scrollingDeltaX) > abs(event.scrollingDeltaY) ? .x : .y
        let delta = axis == .x ? event.scrollingDeltaX : event.scrollingDeltaY
        guard event.hasPreciseScrollingDeltas else {
            if delta != 0 { step(delta < 0 ? 1 : -1, axis: axis) }
            return
        }
        if event.phase == .began || axis != travelAxis { travel = 0; travelAxis = axis }
        travel += delta
        while abs(travel) >= Self.stride {
            let direction: CGFloat = travel < 0 ? 1 : -1
            travel += direction * Self.stride
            guard step(Int(direction), axis: axis) else { travel = 0; break }
            NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        }
    }

    @discardableResult
    private func step(_ by: Int, axis: Axis) -> Bool {
        let next = max(0, min(places.count - 1, index + by))
        guard next != index else { return false }
        index = next
        setName(axis: axis, direction: CGFloat(by))
        applyTimer?.invalidate()
        applyTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.applyTimer = nil
                self.onPick?(self.places[self.index].id)
                self.onRest?()
            }
        }
        return true
    }

    override func accessibilityPerformIncrement() -> Bool { step(1, axis: .y) }
    override func accessibilityPerformDecrement() -> Bool { step(-1, axis: .y) }
}
