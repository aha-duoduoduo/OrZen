import AppKit
import OrZenKit
import SwiftUI

/// The sidebar foot: each agent's usage, with its limits on hover (settings are at the top since
/// 2026-11-30); at the end, while the system keeps OrZen from notifying, a way to allow it.
@MainActor
final class SidebarFooter: NSView {
    /// A row of the rings. (Briefly 44, to share its middle with a composer standing
    /// 8 over the window's bottom; the composer went back to 20.)
    static let height: CGFloat = 48
    /// The rings' middle, from the row's top: 28 over the panel's bottom, so as much room is under
    /// them as over them to the text of the list's last row, about 20 each: more than between two
    /// rows' texts (16), less than before a group set apart (28). (The user's, 2026-11-30: centred
    /// in the row they had 8.5 under and 28 over; then 12 each was too tight.)
    static let middle: CGFloat = 20

    private(set) var preferredHeight: CGFloat = 0
    /// The height the list leaves it now: on its way to `preferredHeight` when that changes in a
    /// window on screen, so the rows over it (归档 at the foot) glide up or down with it.
    private(set) var shownHeight: CGFloat = 0
    /// Called as `shownHeight` changes.
    var onHeightChange: (() -> Void)?
    private var glide: (from: CGFloat, start: CFTimeInterval)?
    private var link: CADisplayLink?

    private struct Usage: Equatable {
        var agent: String
        var name: String
        var windows: [LimitWindow]
    }

    private let app: AppModel
    private let blocked = IconButton(symbol: "bell.slash", size: Theme.symbolRow, color: Theme.warm)
    private var usages: [Usage] = []
    private var items: [UsageItem] = []
    private var observing: Observing?
    private var popover: NSPopover?
    private var shown: String?

    init(app: AppModel) {
        self.app = app
        super.init(frame: .zero)
        blocked.toolTip = String(localized: "系统没有允许 OrZen 发通知")
        blocked.setAccessibilityLabel(String(localized: "系统没有允许 OrZen 发通知"))
        blocked.action = { Notifier.openSystemSettings() }
        blocked.isHidden = true
        addSubview(blocked)
        observing = Observing { [weak self] in self?.refresh() }
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func fontScaleChanged() {
        for item in items { item.needsDisplay = true }
        needsLayout = true
    }

    override var isFlipped: Bool { true }

    /// The machine being worked on: the open conversation's, else the one a new conversation
    /// starts on; its agents' accounts are the ones whose limits matter now. One that reports
    /// none (its Host without usage) gives way to one that does, named on hover.
    private var machine: HostModel? {
        let working = app.current?.host ?? app.host(app.draft.host)
        if let working, showsWindows(working) { return working }
        return app.hosts.first(where: showsWindows)
    }

    private func showsWindows(_ host: HostModel) -> Bool {
        host.limits.contains { entry in
            app.limitsDisplay.shows(entry.agent) && !LimitWindow.glance(entry.limits?.windows ?? []).isEmpty
        }
    }

    private func refresh() {
        let notificationsBlocked = app.notificationsBlocked
        if blocked.isHidden == notificationsBlocked {
            blocked.isHidden = !notificationsBlocked
            needsLayout = true
        }
        let display = app.limitsDisplay
        let hasSource = app.hosts.contains { host in
            // A Host names its sources only once it has read them (OpenCode and the others through
            // ACP, 2026-12-04): readings with windows are a source whatever it has said.
            if showsWindows(host) { return true }
            if let agents = host.usageWindowAgents { return agents.contains(where: display.shows) }
            // On first connection reserve the space while the Host identifies its accounts.
            return !host.isOffline && HostModel.knownUsageWindowAgents.contains(where: display.shows)
        }
        let height = notificationsBlocked || hasSource ? Self.height : 0
        if height != preferredHeight {
            preferredHeight = height
            move()
        }
        // The number of windows does not decide the footer's height.
        let host = machine
        let shown = (host?.limits ?? []).compactMap { entry -> Usage? in
            let windows = LimitWindow.glance(entry.limits?.windows ?? [])
            guard !windows.isEmpty, display.shows(entry.agent) else { return nil }
            // Its first word: Claude Code is Claude here (the user's, 2026-11-30), on hover too.
            let name = host?.agentName(entry.agent).split(separator: " ").first.map(String.init) ?? entry.agent
            return Usage(agent: entry.agent, name: name, windows: windows)
        }
        let next = display.arranged(shown.map(\.agent)).compactMap { agent in shown.first { $0.agent == agent } }
        guard next != usages else { return }
        usages = next
        for item in items { item.removeFromSuperview() }
        items = next.map { usage in
            let item = UsageItem(name: usage.name, windows: usage.windows)
            item.onHover = { [weak self] inside in self?.hover(usage.agent, inside) }
            addSubview(item)
            return item
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        // On the middle of the rows' states and of the new conversation's symbol at the top.
        blocked.frame = CGRect(x: bounds.width - SidebarCell.inset - 8 - Theme.iconSize / 2 - Theme.control / 2, y: Self.middle - Theme.control / 2,
                               width: Theme.control, height: Theme.control)
        // The rings on the middle of the rows' marks above them, as far as the buttons leave room.
        // The names share what the rings and the 16 between items leave, whatever their order: all
        // whole when they fit, else the longest cut first, point by point, and those it comes down
        // to cut with it (the user's, 2026-12-04, in place of a rule for Antigravity alone).
        let start = SidebarCell.inset + 8 + Theme.iconSize / 2 - 8
        let room = (blocked.isHidden ? bounds.width - SidebarCell.inset : blocked.frame.minX - 8) - start
        let rings = CGFloat(items.count) * UsageItem.ring + CGFloat(max(0, items.count - 1)) * 16
        let cap = Self.share(room - rings, among: items.map(\.fullWidth))
        var x = start
        for item in items {
            item.labelWidth = (min(item.fullWidth, cap) * 2).rounded(.down) / 2
            let width = UsageItem.ring + item.labelWidth
            item.frame = CGRect(x: x, y: 0, width: width, height: Self.middle * 2)
            x += width + 16
        }
    }

    /// The most each of `widths` may take for all of them to fit in `room`: the longest come down
    /// together to it, the shorter keep theirs; unbounded when all fit whole.
    private static func share(_ room: CGFloat, among widths: [CGFloat]) -> CGFloat {
        guard room > 0 else { return 0 }
        var rest = room
        let sorted = widths.sorted()
        for (index, width) in sorted.enumerated() {
            let even = rest / CGFloat(sorted.count - index)
            if even < width { return even }
            rest -= width
        }
        return .greatestFiniteMagnitude
    }

    // MARK: Height

    /// To `preferredHeight`: at once until the window is on screen, gliding after, fading as it goes.
    private func move() {
        guard let window, window.isVisible else {
            glide = nil
            link?.invalidate()
            link = nil
            show(preferredHeight)
            return
        }
        glide = (shownHeight, CACurrentMediaTime())
        guard link == nil else { return }
        // The window's: a hidden view's (the foot while it has no height) does not tick.
        let link = window.displayLink(target: self, selector: #selector(step(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func step(_ link: CADisplayLink) {
        guard let glide else { return }
        // The curve and length of a group opening (`SidebarController.opening`): ease in and out.
        let linear = min(1, (CACurrentMediaTime() - glide.start) / SidebarController.opening)
        let eased = linear < 0.5 ? 4 * linear * linear * linear : 1 - pow(-2 * linear + 2, 3) / 2
        show(glide.from + (preferredHeight - glide.from) * CGFloat(eased))
        if linear >= 1 {
            self.glide = nil
            link.invalidate()
            self.link = nil
        }
    }

    private func show(_ height: CGFloat) {
        shownHeight = height
        alphaValue = height / Self.height
        isHidden = height == 0
        onHeightChange?()
    }

    /// The limits show while the pointer is on an agent.
    private func hover(_ agent: String, _ inside: Bool) {
        if inside {
            guard let index = usages.firstIndex(where: { $0.agent == agent }) else { return }
            popover?.close()
            let usage = usages[index]
            let popover = NSPopover()
            popover.behavior = .applicationDefined
            popover.contentViewController = NSHostingController(rootView: UsagePopover(name: items[index].namesItself ? nil : usage.name, windows: usage.windows))
            popover.show(relativeTo: items[index].bounds, of: items[index], preferredEdge: .minY)
            self.popover = popover
            shown = agent
        } else if shown == agent {
            popover?.close()
            popover = nil
            shown = nil
        }
        for (index, item) in items.enumerated() { item.emphasized = usages[index].agent == shown }
    }
}

private final class UsageItem: HoverView {
    /// The ring's width; the name follows it 6 on.
    static let ring: CGFloat = 16
    /// A cut name's last characters fade out over this much, less when only a little is cut.
    private static let fade: CGFloat = 10
    /// A name cut shorter than three letters or so fades away as it goes, gone at two: the ring
    /// alone, named on hover (at the narrowest sidebar, four agents' names would be a letter each).
    private static let fading: ClosedRange<CGFloat> = 14...22

    var onHover: ((Bool) -> Void)?
    var emphasized = false { didSet { ring.emphasized = emphasized; needsDisplay = true } }
    private let ring = UsageRingView()
    private let name: String
    /// What follows the ring as it is drawn: 6, then as much of the name as there is room for.
    var labelWidth: CGFloat = 0 { didSet { if labelWidth != oldValue { needsDisplay = true } } }

    init(name: String, windows: [LimitWindow]) {
        self.name = name
        super.init(frame: .zero)
        ring.show(windows)
        addSubview(ring)
        let figures = windows.map { "\($0.displayLabel) " + String(localized: "剩余 \(UsageRings.percentText($0.leftPercent))") }.joined(separator: String(localized: "，"))
        setAccessibilityLabel(figures.isEmpty ? name : name + String(localized: "，") + figures)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// The rings and the agent's name, as the user's reference has them; the figures on hover.
    private var label: NSAttributedString {
        LineText.string(name, font: Theme.meta(), color: emphasized ? Theme.t1 : Theme.t2)
    }
    /// What follows the ring with the whole name.
    var fullWidth: CGFloat { 6 + LineText.width(label) }
    /// Whether its whole name is drawn: if not, the hover names it.
    var namesItself: Bool { labelWidth >= fullWidth - 0.5 }

    override func layout() {
        super.layout()
        ring.frame = CGRect(x: 0, y: (bounds.height - 16) / 2, width: 16, height: 16)
    }

    /// The name cut where its room ends, the cut fading out so the last letter shows only its
    /// left; shorter than `fading`, the whole name fading too.
    override func draw(_ dirtyRect: NSRect) {
        let shown = labelWidth - 6
        let opacity = min(1, max(0, (shown - Self.fading.lowerBound) / (Self.fading.upperBound - Self.fading.lowerBound)))
        guard opacity > 0, let context = NSGraphicsContext.current?.cgContext else { return }
        let full = fullWidth - 6
        let left = Self.ring + 6
        context.saveGState()
        context.setAlpha(opacity)
        context.beginTransparencyLayer(auxiliaryInfo: nil)
        context.clip(to: CGRect(x: left, y: 0, width: shown, height: bounds.height))
        LineText.draw(label, in: CGRect(x: left, y: 0, width: full + 1, height: bounds.height))
        let fade = min(Self.fade, full - shown)
        if fade > 0.5, let gradient = CGGradient(colorsSpace: nil, colors: [NSColor.clear.cgColor, NSColor.black.cgColor] as CFArray, locations: [0, 1]) {
            context.setBlendMode(.destinationOut)
            context.drawLinearGradient(gradient, start: CGPoint(x: left + shown - fade, y: 0), end: CGPoint(x: left + shown, y: 0), options: [.drawsAfterEndLocation])
        }
        context.endTransparencyLayer()
        context.restoreGState()
    }

    override func hoverChanged() { onHover?(hovering) }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
}

/// An agent's limits at a glance: each window the rings show, what is left of it, and when it comes
/// back, in columns lined up across the rows, the same margin all round. The rest is in settings.
struct UsagePopover: View {
    /// The agent's name, when the sidebar shows its ring without it.
    var name: String?
    var windows: [LimitWindow]

    var body: some View {
        Grid(horizontalSpacing: 16, verticalSpacing: 8) {
            if let name {
                GridRow { Text(verbatim: name).fontWeight(.semibold).foregroundStyle(Color(Theme.t1)).gridCellColumns(3) }
            }
            ForEach(windows) { window in
                GridRow {
                    Text(window.displayLabel).gridColumnAlignment(.leading)
                    Text(UsageRings.percentText(window.leftPercent))
                        .fontWeight(.semibold)
                        .foregroundStyle(Color(window.leftPercent <= 0 ? Theme.fail : Theme.t1))
                        .gridColumnAlignment(.trailing)
                    Text(verbatim: TimeText.reset(window.resetsAt) ?? "").gridColumnAlignment(.trailing)
                }
            }
        }
        .font(.orzenMeta)
        .monospacedDigit()
        .foregroundStyle(Color(Theme.t2))
        .padding(14)
        .fixedSize()
    }
}
