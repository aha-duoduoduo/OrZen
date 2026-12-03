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
        if let working, !working.limits.isEmpty { return working }
        return app.hosts.first { !$0.limits.isEmpty } ?? working ?? app.hosts.first
    }

    private func refresh() {
        if blocked.isHidden == app.notificationsBlocked {
            blocked.isHidden = !app.notificationsBlocked
            needsLayout = true
        }
        guard let host = machine else { return }
        // In the order chosen in settings, the ones switched off left out (the user's, 2026-11-26).
        let display = app.limitsDisplay
        let shown = host.limits.compactMap { entry -> Usage? in
            let windows = LimitWindow.glance(entry.limits?.windows ?? [])
            guard !windows.isEmpty, display.shows(entry.agent) else { return nil }
            // Its first word: Claude Code is Claude here (the user's, 2026-11-30), on hover too.
            let name = host.agentName(entry.agent).split(separator: " ").first.map(String.init) ?? entry.agent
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
        // The rings on the middle of the rows' marks above them, as far as the buttons leave room:
        // a long name gives way first to its short one, then to its ring alone, then the item goes.
        let start = SidebarCell.inset + 8 + Theme.iconSize / 2 - 8
        let room = (blocked.isHidden ? bounds.width - SidebarCell.inset : blocked.frame.minX - 8) - start
        for step in Self.fits {
            for (index, item) in items.enumerated() { item.fit(step(usages[index].agent)) }
            let shown = items.filter { !$0.isHidden }
            if shown.reduce(0, { $0 + $1.fittingWidth }) + CGFloat(max(0, shown.count - 1)) * 16 <= room { break }
        }
        var x = start
        for item in items where !item.isHidden {
            let width = item.fittingWidth
            item.frame = CGRect(x: x, y: 0, width: width, height: Self.middle * 2)
            x += width + 16
        }
    }

    /// How each agent's item is drawn, from the roomiest to the narrowest: the user's order
    /// (2026-11-25), Antigravity giving way to Anti, then to its ring, then to nothing; the others
    /// then to their rings, named on hover.
    private static let fits: [(String) -> UsageItem.Fit] = [
        { _ in .full },
        { $0 == "antigravity" ? .short("Anti") : .full },
        { $0 == "antigravity" ? .ring : .full },
        { $0 == "antigravity" ? .none : .full },
        { $0 == "antigravity" ? .none : .ring }
    ]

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
    enum Fit: Equatable { case full, short(String), ring, none }

    var onHover: ((Bool) -> Void)?
    var emphasized = false { didSet { ring.emphasized = emphasized; needsDisplay = true } }
    private let ring = UsageRingView()
    private let name: String
    /// The name as drawn: whole, shortened, or none.
    private var shownName: String

    init(name: String, windows: [LimitWindow]) {
        self.name = name
        shownName = name
        super.init(frame: .zero)
        ring.show(windows)
        addSubview(ring)
        let figures = windows.map { "\($0.displayLabel) " + String(localized: "剩余 \(UsageRings.percentText($0.leftPercent))") }.joined(separator: String(localized: "，"))
        setAccessibilityLabel(figures.isEmpty ? name : name + String(localized: "，") + figures)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// The rings and the agent's name, as the user's reference has them; the figures on hover.
    private var label: NSAttributedString {
        LineText.string(shownName, font: Theme.meta(), color: emphasized ? Theme.t1 : Theme.t2)
    }
    var fittingWidth: CGFloat { shownName.isEmpty ? 16 : 16 + 6 + LineText.width(label) }
    /// Whether its whole name is drawn: if not, the hover names it.
    var namesItself: Bool { shownName == name }

    func fit(_ fit: Fit) {
        let next = switch fit {
        case .full: name
        case .short(let short): short
        case .ring, .none: ""
        }
        isHidden = fit == .none
        if next != shownName { shownName = next; needsDisplay = true }
    }

    override func layout() {
        super.layout()
        ring.frame = CGRect(x: 0, y: (bounds.height - 16) / 2, width: 16, height: 16)
    }

    override func draw(_ dirtyRect: NSRect) {
        LineText.draw(label, in: CGRect(x: 22, y: 0, width: bounds.width - 22, height: bounds.height))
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
