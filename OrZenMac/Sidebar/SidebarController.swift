import AppKit
import OrZenKit

/// One row of the sidebar list. Rows name what they show; cells read it from the models when
/// they are configured, so building all rows copies no conversations.
/// The chats and projects with their conversations, or all conversations by time: a click on the
/// mark at the top, or a pull at the list's top, changes that; under the mark, the machine shown
/// (`SidebarTop`). A row ends with how long ago and its state; an unread result is bold; the open
/// conversation is raised. Usage sits at the foot.
@MainActor
final class SidebarController: NSViewController, NSTableViewDataSource, NSTableViewDelegate {
    let app: AppModel
    let ui: WindowState
    let table = NSTableView()
    let scroll = SidebarScroll()
    private let footer: SidebarFooter
    private let top = SidebarTop()
    private lazy var pull = SidebarPull(scroll: scroll)
    private let panel = MaterialView(.sidebar)
    private let content = NSView()
    var rows: [SidebarRow] = []
    /// The spacer's height (`SidebarRow.spacer`): what the other rows leave of the list, so 更早
    /// and 归档 sit at its foot; a point when they fill it (a table's row has some height).
    var fill: CGFloat = 1
    /// When each row a group's opening just put in shows, by index: once the space opening for
    /// it has gone more than half past it, when a row passing through its place no longer has
    /// its text under this one's (a row's text keeps to its middle).
    var appearing: [Int: (start: CFTimeInterval, length: CFTimeInterval)] = [:]
    /// A group opening or closing: the rows under it glide this long, on this curve.
    static let opening: CFTimeInterval = 0.3
    static let openingCurve = CAMediaTimingFunction(controlPoints: 0.25, 0.8, 0.25, 1)
    private var observing: Observing?
    private var updatesBadge: Observing?
    private var clock: Timer?
    /// The pointer over the sidebar, and the machines' menu open: the top's buttons show.
    private var pointerInside = false
    private var menuOpen = false
    /// Whether the window shows its traffic-light buttons (windowed mode vs full screen).
    private var windowButtons = true
    /// Where the first row starts under the panel's top: fixed in windowed and full-screen alike.
    private static let listTop = SidebarTop.height + SidebarPull.inset
    /// The list's own top inset: smaller in a window so scrolled rows fade out clear of the
    /// lowered top row, while the first row keeps its place (`listTop`).
    var scrollInset: CGFloat { windowButtons ? 4 : SidebarPull.inset }

    init(app: AppModel, ui: WindowState) {
        self.app = app
        self.ui = ui
        footer = SidebarFooter(app: app)
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    enum TopPart { case blank, button }

    /// What of the sidebar's top is at a point in the window: nil off it or while the sidebar is hidden.
    func topPart(at point: NSPoint) -> TopPart? {
        guard let holder = top.superview, !top.isHiddenOrHasHiddenAncestor else { return nil }
        let inHolder = holder.convert(point, from: nil)
        guard top.frame.contains(inHolder) else { return nil }
        return top.hitTest(inHolder) == nil ? .blank : .button
    }

    override func loadView() {
        let column = NSTableColumn(identifier: .init("main"))
        column.resizingMask = .autoresizingMask
        table.addTableColumn(column)
        table.headerView = nil
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.selectionHighlightStyle = .none
        table.style = .plain
        table.gridStyleMask = []
        table.focusRingType = .none
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.dataSource = self
        table.delegate = self

        scroll.documentView = table
        // The foot's fade follows what is below: rows scrolling, rows coming and going.
        scroll.contentView.postsBoundsChangedNotifications = true
        table.postsFrameChangedNotifications = true
        for (name, object) in [(NSView.boundsDidChangeNotification, scroll.contentView as NSView), (NSView.frameDidChangeNotification, table)] {
            NotificationCenter.default.addObserver(self, selector: #selector(listMoved), name: name, object: object)
        }
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = false
        scroll.automaticallyAdjustsContentInsets = false

        let root = SidebarRootView()
        // A floating panel, 8 in from the window's edges, as the subagent panel is.
        panel.contentView = content
        // Behind the list: what a pull at its top shows.
        content.addSubview(pull.stage)
        content.addSubview(scroll)
        content.addSubview(top)
        content.addSubview(footer)
        footer.onHeightChange = { [weak root] in root?.needsLayout = true }
        // A click on the mark changes the order as a pull does, the mark turning with it.
        top.mark.action = { [weak self] in
            self?.toggleOrder()
            self?.top.mark.mark.turn()
        }
        pull.mark = top.mark.mark
        pull.baseInset = scrollInset
        pull.order = { [weak self] in self?.app.listOrder ?? .projects }
        pull.onChange = { [weak self] in self?.toggleOrder() }
        top.device.onPick = { [weak self] scope in self?.app.listScope = scope }
        top.device.action = { [weak self] in self?.showMachines() }
        // With an update waiting, straight to where it is put in place.
        top.settings.action = { [weak self] in
            let selector = self?.top.settings.badged == true ? #selector(AppDelegate.showUpdates(_:)) : #selector(AppDelegate.showSettings(_:))
            NSApp.sendAction(selector, to: nil, from: nil)
        }
        top.search.action = { [weak self] in self?.ui.paletteOpen = true }
        top.compose.action = { [weak self] in
            guard let self else { return }
            // On the machine the list shows, when it shows one.
            if let scope = self.app.listScope, scope != self.app.draft.host {
                self.app.newConversation(host: scope, cwd: .some(nil))
            } else {
                self.app.newConversation()
            }
        }
        root.addSubview(panel)
        root.onLayout = { [weak self] in self?.place() }
        root.onPointer = { [weak self] inside in
            self?.pointerInside = inside
            self?.updateButtons()
        }
        top.device.onRest = { [weak self] in self?.updateButtons() }
        top.device.onFlag = { [weak self] in self?.updateButtons() }
        updateButtons(animated: false)
        view = root
        #if ORZEN_TEST_HOOKS
        renderTopForTest()
        #endif
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        observing = Observing { [weak self] in
            guard let self else { return }
            self.reload()
            self.keepSelectionClear()
            self.locate()
            self.top.compose.isOn = self.app.selection == .new
            self.top.mark.order = self.app.listOrder
            self.top.device.update(hosts: self.app.hosts, scope: self.app.listScope)
        }
        updatesBadge = Observing { [weak self] in
            guard let self else { return }
            let waiting = self.app.updateWaiting
            guard waiting != self.top.settings.badged else { return }
            self.top.settings.badged = waiting
            self.top.settings.setAccessibilityValue(waiting ? String(localized: "有更新") : nil)
            self.updateButtons()
        }
        // Times move on at the turn of each minute, the minute every list measures from.
        let clock = Timer(fire: TimeText.minute().addingTimeInterval(60.05), interval: 60, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.minutePassed() }
        }
        RunLoop.main.add(clock, forMode: .common)
        self.clock = clock
        // ⌘ held a moment: the first nine conversations show the number that opens them.
        NSEvent.addLocalMonitorForEvents(matching: [.flagsChanged, .keyDown]) { [weak self] event in
            guard let self else { return event }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting([.numericPad, .function, .capsLock])
            self.hintTimer?.invalidate()
            if event.type == .flagsChanged, flags == .command, event.window === self.view.window {
                self.hintTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: false) { [weak self] _ in
                    MainActor.assumeIsolated { self?.showJumpHints(true) }
                }
            } else {
                self.showJumpHints(false)
            }
            return event
        }
        // ⌘-Tab leaves with ⌘ still down: the key coming up is told to the next app.
        NotificationCenter.default.addObserver(self, selector: #selector(hideJumpHints), name: NSApplication.didResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
    }

    @objc private func fontScaleChanged() {
        fill = fill(for: rows)
        table.reloadData()
        place()
    }

    /// The day the list was last laid out for: past midnight, today's rows are yesterday's.
    private var listedDay = Calendar.current.startOfDay(for: Date())

    private func minutePassed() {
        let day = Calendar.current.startOfDay(for: Date())
        if day != listedDay {
            listedDay = day
            reload()
        }
        refreshVisible()
    }

    private var hintTimer: Timer?
    var hinting = false

    @objc private func hideJumpHints() {
        hintTimer?.invalidate()
        showJumpHints(false)
    }

    private func showJumpHints(_ show: Bool) {
        guard show != hinting else { return }
        hinting = show
        var number = 0
        for (index, row) in rows.enumerated() {
            guard case .conversation = row else { continue }
            number += 1
            guard number <= 9 else { break }
            (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? ConversationCell)?.jump = show ? number : nil
        }
    }

    private func place() {
        let bounds = view.bounds
        let inset = Theme.sidebarInset
        panel.frame = CGRect(x: inset, y: inset, width: max(0, bounds.width - inset), height: max(0, bounds.height - 2 * inset))
        refreshCorners()
        let inner = panel.frame.size
        // The foot rises from under the panel's edge as the list makes room for it.
        let foot = footer.shownHeight
        footer.frame = CGRect(x: 0, y: foot - SidebarFooter.height, width: inner.width, height: SidebarFooter.height)
        // The mark and the buttons (the panel starts 8 down), then the list, which scrolls up to
        // them and fades out there while its first row stays at `listTop`.
        let scrollTop = Self.listTop - scrollInset
        top.frame = CGRect(x: 0, y: max(foot, inner.height - SidebarTop.frameHeight), width: inner.width, height: SidebarTop.frameHeight)
        scroll.frame = CGRect(x: 0, y: foot, width: inner.width, height: max(0, inner.height - scrollTop - foot))
        pull.stage.frame = CGRect(x: 0, y: scroll.frame.maxY - PullStage.height, width: inner.width, height: PullStage.height)
        // A pull lowers the list's top for a moment (`SidebarPull`); otherwise it is the list's own.
        if scroll.contentInsets.top < scrollInset {
            scroll.contentInsets = NSEdgeInsets(top: scrollInset, left: 0, bottom: 0, right: 0)
        }
        // Taller or shorter, the list leaves the spacer another height, in place.
        let next = fill(for: rows)
        if next != fill, let spacer = rows.firstIndex(of: .spacer) {
            fill = next
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0
                table.noteHeightOfRows(withIndexesChanged: [spacer])
            }
        }
        updateFade(top: scroll.contentInsets.top)
    }

    func refreshCorners() { panel.fitSidebarCorners(inWindow: windowButtons) }

    /// The spacer's height for `rows` in the list as tall as it is now, its top inset kept for the
    /// list's own (a pull lowers it for a moment).
    func fill(for rows: [SidebarRow]) -> CGFloat {
        let used = rows.reduce(CGFloat(0)) { $0 + $1.height }
        return max(1, scroll.frame.height - scrollInset - used).rounded()
    }

    // MARK: Order and machine

    /// The top's buttons in while the pointer is over the sidebar, the machines' menu is open or
    /// the wheel goes through them; out after (the user's, 2026-11-30).
    private func updateButtons(animated: Bool = true) {
        var show = pointerInside || menuOpen || top.device.isStepping
        #if ORZEN_TEST_HOOKS
        // `-OrZenTopButtons YES` or `NO` holds them, for pictures taken without the pointer.
        if UserDefaults.standard.string(forKey: "OrZenTopButtons") != nil { show = UserDefaults.standard.bool(forKey: "OrZenTopButtons") }
        #endif
        top.showButtons(show, animated: animated)
    }

    private func toggleOrder() { app.listOrder = app.listOrder == .projects ? .time : .projects }

    /// The title bar sliding down over the window in full screen covers the row: it fades, as the
    /// window's top row does, in the caller's animation.
    func titlebarDown(_ down: Bool) {
        top.animator().alphaValue = down ? 0 : 1
    }

    /// In a window the top row sits midway between the window's buttons and the first row; in full
    /// screen it moves back up, while the list's rows stay where they are.
    func setWindowButtons(_ shown: Bool, animated: Bool) {
        guard shown != windowButtons else { return }
        let previousInset = scrollInset
        windowButtons = shown
        let nextInset = scrollInset
        pull.baseInset = nextInset
        (animated ? top.animator() : top).rowDrop = SidebarTop.rowDrop(windowButtons: shown)
        let origin = scroll.contentView.bounds.minY - (nextInset - previousInset)
        place()
        if scroll.contentInsets.top <= previousInset + 0.5 {
            scroll.contentInsets.top = nextInset
            scroll.contentView.setBoundsOrigin(NSPoint(x: 0, y: origin))
            scroll.reflectScrolledClipView(scroll.contentView)
            updateFade(top: scroll.contentInsets.top)
        }
    }

    /// The machines, from a click on the machine shown, each with its symbol: all of them first, each saying when it is out of
    /// reach, old, or waits for you.
    private func showMachines() {
        let menu = NSMenu()
        menu.autoenablesItems = false
        if app.hosts.count > 1 {
            let all = ActionItem(String(localized: "全部"), checked: app.listScope == nil) { [weak self] in self?.app.listScope = nil }
            all.image = DeviceButton.menuImage(StepSymbols.allMachines)
            menu.addItem(all)
            // From the symbols' column to as far from the right edge (the user's, 2026-11-30).
            menu.addItem(MenuRule.item(inset: 30))
        }
        for host in app.hosts {
            let item = ActionItem(host.name, checked: app.listScope == host.id || app.hosts.count == 1) { [weak self] in self?.app.listScope = host.id }
            let waiting = host.sidebar.counts.waiting
            item.subtitle = host.isOffline ? String(localized: "离线") : host.needsUpdate ? String(localized: "需要更新")
                : waiting > 0 ? String(localized: "\(waiting) 个待处理") : nil
            item.image = DeviceButton.menuImage(host.machineSymbol)
            menu.addItem(item)
        }
        // macOS 27 hides menu items' images unless an item asks to show its own, and the phone's
        // menu draws each machine's (the user's, 2026-11-30).
        if #available(macOS 27, *) {
            for item in menu.items where item.image != nil { item.preferredImageVisibility = .visible }
        }
        // The menu leaves 29.5 points before the symbols (the check's column) and 17.5 after the
        // longest name: as wide again after it, so the sides look even (the user's, 2026-11-30).
        menu.minimumWidth = menu.size.width + 12
        let device = top.device
        menuOpen = true
        updateButtons(animated: false)
        menu.popUp(positioning: nil, at: NSPoint(x: 4, y: device.bounds.maxY + 4), in: device)
        // The menu ran its own loop: where the pointer is now.
        menuOpen = false
        if let window = view.window {
            pointerInside = view.bounds.contains(view.convert(window.convertPoint(fromScreen: NSEvent.mouseLocation), from: nil))
        }
        updateButtons()
    }

    /// When the list last moved under the pointer: a row it brings there is not one the pointer
    /// rests on, and building its transcript ahead would only churn the kept ones.
    var listMovedAt: CFTimeInterval = 0

    @objc private func listMoved() {
        listMovedAt = CACurrentMediaTime()
        updateFade(top: scroll.contentInsets.top)
        // At launch the list gets its size after the selection is restored.
        keepSelectionClear()
    }

    /// Rows scrolled up fade out above where the list starts, as the transcript does under its
    /// title; while more rows are below, the last that shows fades out over more
    /// than a row's height above the foot, so the list never seems to end where it does not.
    private func updateFade(top: CGFloat) {
        scroll.wantsLayer = true
        guard let layer = scroll.layer, layer.bounds.height > 0 else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let fade = (layer.mask as? CAGradientLayer) ?? CAGradientLayer()
        if layer.mask !== fade {
            fade.colors = [NSColor.clear, .black, .black, .clear].map(\.cgColor)
            // The scroll view's layer is flipped: (0.5, 0) is the top edge.
            fade.startPoint = CGPoint(x: 0.5, y: 0)
            fade.endPoint = CGPoint(x: 0.5, y: 1)
            layer.mask = fade
        }
        fade.frame = layer.bounds
        let height = layer.bounds.height
        let clip = scroll.contentView.bounds
        let below = table.frame.height - clip.maxY > 1
        let stops = [0, top, height - (below ? 36 : 2), height - 2]
        fade.locations = stops.map { NSNumber(value: Double(min(1, max(0, $0 / height)))) }
        CATransaction.commit()
    }

    // MARK: Rows

    var shownList: (order: ListOrder, scope: String?) = (.projects, nil)

    /// A group just opened by a click, whose rows come into sight once they are in.
    var opened: String?

    func toggle(_ id: String, _ open: Bool) {
        opened = open ? id : nil
        app.groupChoices[id] = open
    }

    /// A group's rest shown or folded again. Folded from its end, far down, its chevron keeps its
    /// place on the screen, the rows under it with it, not those that were further down.
    func unfold(_ group: String, _ open: Bool) {
        let clip = scroll.contentView
        let fold = { (rows: [SidebarRow]) in
            rows.firstIndex { if case .more(group, _, _, _) = $0 { true } else if case .less(group) = $0 { true } else { false } }
        }
        let before = fold(rows).map { table.rect(ofRow: $0).maxY - clip.bounds.minY }
        if open { app.unfolded.insert(group) } else { app.unfolded.remove(group) }
        // Now, not on the next pass, so the chevron is found where the rows put it.
        reload()
        guard !open, let before, let index = fold(rows) else { return }
        let end = max(-scroll.contentInsets.top, table.frame.height + scroll.contentInsets.bottom - clip.bounds.height)
        let y = min(max(-scroll.contentInsets.top, table.rect(ofRow: index).maxY - before), end)
        if y < clip.bounds.minY { clip.setBoundsOrigin(NSPoint(x: clip.bounds.minX, y: y)) }
    }

    static func groupId(_ row: SidebarRow) -> String? {
        switch row {
        case .group(let host, let key, _, _, _): SidebarModel.groupId(host: host, key: key)
        case .chats: SidebarRow.chatsId
        case .archive: SidebarRow.archiveId
        case .day(let day, _, _, _): SidebarRow.dayId(day)
        default: nil
        }
    }

    /// An opened group's first rows, opening under the fold, glide into sight, its title kept in
    /// view, as Finder brings an opened folder's contents up.
    func reveal(from header: Int, count: Int) {
        guard count > 0, header + 1 < rows.count else { return }
        let last = min(header + count, header + 6, rows.count - 1)
        let wanted = table.rect(ofRow: header).union(table.rect(ofRow: last))
        let clip = scroll.contentView
        let visible = clip.bounds
        let insets = scroll.contentInsets
        guard wanted.maxY > visible.maxY - insets.bottom else { return }
        let end = max(-insets.top, table.frame.height + insets.bottom - visible.height)
        let y = min(wanted.maxY + insets.bottom - visible.height, wanted.minY - insets.top, end)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.28
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            clip.animator().setBoundsOrigin(NSPoint(x: visible.minX, y: y))
        }
    }

    /// Shows the sidebar when it is hidden, for a project to be found in it.
    var onLocate: (() -> Void)?

    /// A project chosen in ⌘K (`AppModel.locate`), open now: it comes up to the list's top, unless
    /// it and its first conversations are in sight already.
    private func locate() {
        guard let project = app.locating else { return }
        app.locating = nil
        let id = SidebarModel.groupId(host: project.host, key: project.cwd)
        guard let header = rows.firstIndex(where: { Self.groupId($0) == id }) else { return }
        onLocate?()
        var last = header
        while last + 1 < rows.count, last - header < 5, case .conversation = rows[last + 1] { last += 1 }
        let wanted = table.rect(ofRow: header).union(table.rect(ofRow: last))
        let clip = scroll.contentView
        let visible = clip.bounds
        let insets = scroll.contentInsets
        guard wanted.minY < visible.minY + insets.top || wanted.maxY > visible.maxY - insets.bottom else { return }
        let end = max(-insets.top, table.frame.height + insets.bottom - visible.height)
        let y = min(max(-insets.top, wanted.minY - insets.top), end)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.28
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            clip.animator().setBoundsOrigin(NSPoint(x: visible.minX, y: y))
        }
    }

    /// The conversation just opened, clear of the fades at the list's ends, where it would read as
    /// put away: brought in by as much as it lies under one.
    var clearedSelection: Selection?

    private func keepSelectionClear() {
        guard app.selection != clearedSelection else { return }
        guard case .conversation(let host, let id) = app.selection else { return clearedSelection = app.selection }
        // Until its row is listed and the list has its size (at launch, a moment after), the
        // next change tries again.
        guard scroll.bounds.height > 0,
              let index = rows.firstIndex(where: { if case .conversation(host, id, _, _) = $0 { return true }; return false }) else { return }
        clearedSelection = app.selection
        let row = table.rect(ofRow: index)
        let clip = scroll.contentView
        let visible = clip.bounds
        let insets = scroll.contentInsets
        let below = table.frame.height - visible.maxY > 1
        let top = visible.minY + insets.top
        let bottom = visible.minY + scroll.bounds.height - (below ? 36 : 2)
        var y = visible.minY
        if row.maxY > bottom, row.height < bottom - top {
            y += row.maxY - bottom
        } else if row.minY < top {
            y -= top - row.minY
        } else {
            return
        }
        let end = max(-insets.top, table.frame.height + insets.bottom - visible.height)
        y = min(max(-insets.top, y), end)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.2
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            clip.animator().setBoundsOrigin(NSPoint(x: visible.minX, y: y))
        }
    }

    func refreshVisible() {
        let visible = table.rows(in: table.visibleRect)
        let now = TimeText.minute()
        for index in visible.location..<NSMaxRange(visible) where index < rows.count {
            (table.view(atColumn: 0, row: index, makeIfNecessary: false) as? SidebarCell)?.configure(rows[index], app: app, ui: ui, now: now)
        }
    }

}


/// The sidebar's view: it lays out the list and the footer when its size or safe area changes,
/// and says when the pointer comes over it and leaves.
private final class SidebarRootView: NSView {
    var onLayout: (() -> Void)?
    var onPointer: ((Bool) -> Void)?
    private var pointerArea: NSTrackingArea?

    override func layout() {
        super.layout()
        onLayout?()
    }

    /// The split view holds the column in a view that clips it. On macOS 26 the panel's glass
    /// casts a shadow, which was cut off at the column's edge, a hard line by the panel's right
    /// corners; unclipped, it falls on the reading area as the composer's does. (On 27 the glass
    /// casts none.)
    override func viewDidMoveToSuperview() {
        super.viewDidMoveToSuperview()
        superview?.clipsToBounds = false
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        guard pointerArea == nil else { return }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
        addTrackingArea(area)
        pointerArea = area
    }

    override func mouseEntered(with event: NSEvent) { onPointer?(true) }
    override func mouseExited(with event: NSEvent) { onPointer?(false) }
}

#if ORZEN_TEST_HOOKS
extension SidebarController {
    /// `-OrZenRenderTop <folder>`: a few seconds in, the sidebar's top drawn at one and at two pixels
    /// a point, over a plain ground, as top-1x.png and top-2x.png: how it looks on a screen at 1x
    /// without one (every screen here is at 2x). Symbols and text come out as drawn; layers drawn
    /// by Core Animation (the mark) do not.
    fileprivate func renderTopForTest() {
        guard let folder = UserDefaults.standard.string(forKey: "OrZenRenderTop") else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
            guard let self else { return }
            let bounds = self.top.bounds
            for scale in [1, 2] {
                // At 1x the parts sit on whole points, as the top puts them on a screen at 1x
                // (`backingAlignedRect`); this Mac's screens are at 2x, where they sit on half points.
                if scale == 1 {
                    for view in self.top.subviews { view.frame = NSIntegralRectWithOptions(view.frame, .alignAllEdgesNearest) }
                }
                defer { if scale == 1 { self.top.needsLayout = true; self.top.layoutSubtreeIfNeeded() } }
                guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(bounds.width) * scale, pixelsHigh: Int(bounds.height) * scale,
                                                 bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0) else { continue }
                rep.size = bounds.size
                NSGraphicsContext.saveGraphicsState()
                NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
                self.top.effectiveAppearance.performAsCurrentDrawingAppearance { NSColor.windowBackgroundColor.setFill() }
                bounds.fill()
                NSGraphicsContext.restoreGraphicsState()
                self.top.cacheDisplay(in: bounds, to: rep)
                try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: folder).appendingPathComponent("top-\(scale)x.png"))
            }
        }
    }
}
#endif
