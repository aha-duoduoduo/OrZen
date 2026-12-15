import AppKit

/// The main window: the sidebar and the detail in a split view on a frosted ground, the cards
/// floating over the detail at the right, and the app's own top row over them (the sidebar's
/// switch, the title, the cards' switch). Every column draws its own glass and the system draws
/// nothing over them, so the window looks the same in full screen. ⌘K lays its palette over the
/// whole window.
@MainActor
final class MainWindowController: NSWindowController, NSWindowDelegate, NSMenuItemValidation, TranscriptActions {
    private let app: AppModel
    /// What this window shows besides the app's model: picked and renamed rows, what is over it.
    let ui = WindowState()
    private let split = NSSplitViewController()
    private let detail: DetailController
    let cards: CardStackController
    let topBar = TopBar()
    let ground: GroundController
    private var observing: Observing?
    private let notices = Notices()
    private var palette: PaletteView?
    private var folderPicker: FolderPicker?
    private var mediaViewer: MediaViewer?
    private var alerting = false
    /// In full screen, where the title bar stands in the window holding it, whether it is coming
    /// down, and the watch on it.
    var titlebarTop: CGFloat?
    var titlebarComing = false
    var titlebarWatch: [NSObjectProtocol] = []
    /// Where the window was before full screen, to animate back to.
    var windowedFrame: NSRect?
    /// Keeps the regular corner for the transition, when the system stops rounding the window.
    var windowedCorner = Theme.sidebarInset + Theme.sidebarCorner
    /// Going into or out of full screen: the frame moving then is not where the window was left.
    var changingFullScreen = false

    var sidebar: NSSplitViewItem!
    /// The column widths, saved since the window had a subagent panel.
    private static let sidebarDefaults = "NSSplitView Subview Frames OrZen.columns"

    init(app: AppModel) {
        self.app = app
        detail = DetailController(app: app, ui: ui)
        cards = CardStackController(app: app)
        ground = GroundController(content: split, topBar: topBar)
        let window = MainWindow(contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.toolbarStyle = .unified
        // The frosted ground shows the desktop through the window.
        window.isOpaque = false
        window.backgroundColor = .clear
        window.isRestorable = false
        window.isReleasedWhenClosed = false
        window.tabbingMode = .disallowed
        // The saved frame while the window is still empty (laid out again when filled), and
        // before it has a delegate, whose move and resize handlers expect the columns.
        let restored = Self.restoreFrame(window)
        super.init(window: window)
        window.delegate = self
        window.isBlankTop = { [weak self] point in self?.isBlankTop(point) ?? false }
        // An empty toolbar: it only makes the title bar as tall as the top row, so the window's
        // buttons line up with the row's. Set while the window is empty: added to the filled
        // window, it lays all of it out again.
        let toolbar = NSToolbar(identifier: "OrZen.main")
        toolbar.allowsUserCustomization = false
        window.toolbar = toolbar

        // Set up as the controller's own split view is: its items are arranged by the controller.
        let columns = UndividedSplitView()
        columns.isVertical = true
        columns.dividerStyle = .thin
        columns.arrangesAllSubviews = false
        columns.translatesAutoresizingMaskIntoConstraints = false
        columns.autoresizingMask = [.width, .height]
        split.splitView = columns
        // Plain columns, not the system's sidebar and inspector: those come with titlebar sections
        // the system draws in full screen (a band, or a block over the sidebar).
        sidebar = NSSplitViewItem(viewController: SidebarController(app: app, ui: ui))
        sidebar.canCollapse = true
        sidebar.holdingPriority = NSLayoutConstraint.Priority(270)
        sidebar.minimumThickness = 220
        sidebar.maximumThickness = 340
        split.addSplitViewItem(sidebar)
        // Room for a line of the conversation and the composer's row under it.
        let conversation = NSSplitViewItem(viewController: detail)
        conversation.minimumThickness = 440
        split.addSplitViewItem(conversation)
        let firstRun = UserDefaults.standard.object(forKey: Self.sidebarDefaults) == nil
        split.splitView.autosaveName = "OrZen.columns"
        window.contentViewController = ground
        window.contentMinSize = NSSize(width: 860, height: 560)
        window.setFrameAutosaveName("main")
        if !restored || !Self.restoreFrame(window) {
            window.setContentSize(NSSize(width: 1440, height: 900))
            window.center()
        }
        if firstRun {
            // The sidebar floats 8 in from the window's edges, so its column is 8 wider.
            window.layoutIfNeeded()
            split.splitView.setPosition(Theme.sidebarWidth + 8, ofDividerAt: 0)
        }
        // The cards float over the columns, under what opens over the whole window (⌘K). The window
        // opens without them; they come when asked for or when something is shown on one.
        cards.view.frame = split.view.bounds
        cards.view.autoresizingMask = [.width, .height]
        split.view.addSubview(cards.view)
        cards.onCovered = { [weak self] animated in self?.followCards(animated: animated) }
        ground.onPicture = { [weak self] picture in self?.cards.groundPicture = picture }
        cards.onState = { [weak self] in
            guard let self else { return }
            self.topBar.showTiles(self.cards.isShown && self.app.current != nil, on: self.cards.tiled)
        }
        topBar.onTiles = { [weak self] in self?.cards.toggleTiles() }
        topBar.onSidebar = { [weak self] in self?.toggleSidebarColumn(nil) }
        sidebarController?.onLocate = { [weak self] in
            guard let self, self.sidebar.isCollapsed else { return }
            self.toggleSidebarColumn(nil)
        }
        topBar.onAgents = { [weak self] in self?.toggleCards(nil) }
        detail.onShowAgents = { [weak self] in self?.cards.showAgents() }
        app.onSelectionChange = { [weak self] in self?.selectionChanged() }
        topBar.trailing = detail.topControls
        notices.observe(NSSplitView.didResizeSubviewsNotification, object: split.splitView) { [weak self] _ in
            MainActor.assumeIsolated { self?.followColumns() }
        }
        observing = Observing { [weak self] in self?.follow() }
        ground.prepare()
        followColumns()
    }
    required init?(coder: NSCoder) { fatalError() }

    /// On the top row, over the detail or the sidebar's top, and on nothing that takes a click.
    private func isBlankTop(_ point: NSPoint) -> Bool {
        guard let row = topBar.superview else { return false }
        let inRow = row.convert(point, from: nil)
        let sidebarTop = sidebarController?.topPart(at: point)
        guard topBar.hitTest(inRow) == nil, sidebarTop != .button else { return false }
        return topBar.frame.contains(inRow) || sidebarTop == .blank
    }

    /// After the frame that shows it: a change to the defaults has AppKit read them again, half a
    /// millisecond of the click.
    private func selectionChanged() {
        AfterFrame.run { [weak self] in self?.app.saveSelection() }
        if !ui.picked.isEmpty { ui.picked = [] }
    }

    private func follow() {
        // The window keeps its title for the Window menu and Mission Control; the top row shows it.
        // Set after the frame that shows the change: it goes through the window server, about
        // a millisecond of a switch.
        if window?.title != title {
            let title = title
            AfterFrame.run { [weak self] in self?.window?.title = title }
        }
        let current = app.current
        topBar.show(title: title, subtitle: subtitle, conversation: current.map { "\($0.host.id)|\($0.id)" },
                    generated: current?.conversation?.titleSource == "generated")
        showPalette(ui.paletteOpen)
        showFolders(ui.choosingFolder)
        if let message = app.lastError { alert(message) }
    }

    /// A machine away comes first; otherwise a subagent names the conversation that handed it the
    /// work, a branch the one it came from.
    private var subtitle: String {
        guard let current = app.current, let conversation = current.conversation else { return "" }
        if current.host.isOffline { return String(localized: "\(current.host.name) · 离线，正在重新连接") }
        func title(_ id: String) -> String {
            let title = current.host.conversations[id]?.title ?? ""
            return title.isEmpty ? String(localized: "另一个对话") : title
        }
        if let parent = conversation.parentId {
            let from = title(parent)
            return conversation.isAside ? String(localized: "旁问 · 来自 \(from)").spacedName : String(localized: "子代理 · 来自 \(from)").spacedName
        }
        if let origin = conversation.forkedFrom {
            let from = title(origin.conversationId)
            return String(localized: "分支自 \(from)").spacedName
        }
        return ""
    }

    private var title: String {
        guard let current = app.current else { return String(localized: "新对话") }
        let title = current.conversation?.title ?? ""
        return title.isEmpty ? String(localized: "menu.conversation", defaultValue: "对话") : title
    }

    // MARK: Frame

    /// Puts the window back where it was left. AppKit's own restore pulls a window saved on
    /// another display onto the main one; the saved rectangle is used as it is, as long as most
    /// of it still lies on a screen.
    private static func restoreFrame(_ window: NSWindow) -> Bool {
        guard let saved = UserDefaults.standard.string(forKey: "NSWindow Frame main") else { return false }
        let parts = saved.split(separator: " ").compactMap { Double($0) }
        guard parts.count >= 4 else { return false }
        var frame = NSRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
        func shown(on screen: NSScreen) -> CGFloat {
            let part = screen.visibleFrame.intersection(frame)
            return part.isNull ? 0 : part.width * part.height
        }
        guard let screen = NSScreen.screens.max(by: { shown(on: $0) < shown(on: $1) }),
              shown(on: screen) > frame.width * frame.height / 2 else { return false }
        let area = screen.visibleFrame
        frame.size.width = min(frame.width, area.width)
        frame.size.height = min(frame.height, area.height)
        frame.origin.x = min(max(frame.minX, area.minX), area.maxX - frame.width)
        frame.origin.y = min(max(frame.minY, area.minY), area.maxY - frame.height)
        window.setFrame(frame, display: false)
        return true
    }

    private func saveFrame() {
        guard let window, !changingFullScreen, !window.styleMask.contains(.fullScreen) else { return }
        window.saveFrame(usingName: "main")
    }

    func windowDidMove(_ notification: Notification) { saveFrame() }
    func windowDidEndLiveResize(_ notification: Notification) { saveFrame() }

    /// ⌘F opens the find bar; ⌘G and ⇧⌘G move through its matches.
    func find(_ step: Int?) { detail.find(step) }
    func addFiles() { detail.addFiles() }

    /// The text's size for a moment over the conversation's column, as ⌘+, ⌘- and ⌘0 change it.
    func showZoomHUD() { topBar.showZoom() }

    // MARK: Columns

    @objc func toggleSidebarColumn(_ sender: Any?) {
        NSAnimationContext.runAnimationGroup { _ in
            sidebar.animator().isCollapsed.toggle()
        } completionHandler: { [weak self] in
            // The split view's last resize note comes before the column's last frame: the
            // title would stay a few points short of where it belongs.
            self?.followColumns()
        }
    }

    /// The 显示 menu names what the sidebar's and the cards' items would do; moving through the
    /// cards needs them shown.
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        if item.action == #selector(toggleSidebarColumn(_:)) { item.title = sidebar.isCollapsed ? String(localized: "显示侧栏") : String(localized: "隐藏侧栏") }
        if item.action == #selector(toggleCards(_:)) { item.title = cards.isShown ? String(localized: "隐藏卡片") : String(localized: "显示卡片") }
        if item.action == #selector(toggleTiles(_:)) { item.title = cards.tiled ? String(localized: "叠放卡片") : String(localized: "平铺卡片") }
        if [#selector(nextCard(_:)), #selector(previousCard(_:)), #selector(toggleTiles(_:))].contains(item.action) { return cards.isShown && app.current != nil }
        return true
    }

    @objc func toggleCards(_ sender: Any?) { cards.toggle() }
    #if ORZEN_TEST_HOOKS
    /// Where the conversation's middle shows now, on its way or there (`MotionProbe`).
    var textPlace: Double { detail.textPlace }
    #endif
    @objc func nextCard(_ sender: Any?) { cards.next() }
    @objc func previousCard(_ sender: Any?) { cards.previous() }
    @objc func toggleTiles(_ sender: Any?) { cards.toggleTiles() }
    @objc func newAside(_ sender: Any?) { cards.newAside() }

    /// The conversation's column and composer keep clear of the cards, sliding over as they come
    /// and go.
    private func followCards(animated: Bool) {
        let left = cards.coveredFrom.map { detail.view.convert(NSPoint(x: $0, y: 0), from: nil).x }
        detail.cover(from: left, animated: animated)
        topBar.detailRight = min(detail.view.convert(detail.view.bounds, to: nil).maxX, cards.coveredFrom ?? .infinity)
    }

    /// A link in the open conversation, as a card would show it.
    private func previewResource(_ link: String, any: Bool) -> PreviewResource? {
        PreviewResource.link(link, host: app.current?.host, conversation: app.current?.conversation, any: any)
    }

    private func preview(_ resource: PreviewResource) { cards.preview(resource) }

    /// What a conversation shows, in the viewer over the window. It stands in for the top row,
    /// and over the sidebar's titles, in a window of their own.
    func showMedia(_ gallery: MediaGallery, context: MediaContext, from source: @escaping (MediaItem) -> CGRect?) {
        guard mediaViewer == nil, !gallery.items.isEmpty else { return }
        let viewer = MediaViewer(gallery: gallery, context: context)
        viewer.frame = split.view.bounds
        viewer.autoresizingMask = [.width, .height]
        viewer.sourceFrame = source
        viewer.onCard = { [weak self] item in self?.showOnCard(item) }
        viewer.onClose = { [weak self] in
            guard let self else { return }
            self.mediaViewer = nil
            self.topBar.isHidden = false
            NSAnimationContext.runAnimationGroup { context in
                context.duration = Theme.quickDuration
                self.topBar.animator().alphaValue = 1
            }
            self.detail.focusComposer()
        }
        split.view.addSubview(viewer)
        mediaViewer = viewer
        gallery.more? { [weak viewer] items in viewer?.grow(to: items) ?? false }
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = Theme.quickDuration
            topBar.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            MainActor.assumeIsolated { if self?.mediaViewer != nil { self?.topBar.isHidden = true } }
        })
        viewer.open()
    }

    /// A piece of media on a card beside the conversation.
    func showOnCard(_ item: MediaItem) {
        switch item.origin {
        case .attachment(let attachment):
            preview(PreviewResource(content: .attachment(attachment), host: app.current?.host, conversationId: app.current?.conversation?.id))
        case .source(let source):
            if let resource = previewResource(source, any: true) { preview(resource) }
        case .picture:
            break
        }
    }

    /// Where the conversation's column runs across the window, for what opens over it.
    private var conversationColumn: ClosedRange<CGFloat> {
        let frame = detail.view.convert(detail.view.bounds, to: split.view)
        return frame.minX...frame.maxX
    }

    private func followColumns() {
        rememberWindowedCorner()
        for overlay in [palette, folderPicker] as [OverlayView?] { overlay?.column = conversationColumn }
        // Where the conversation's column starts now, as the sidebar slides: whether it is
        // folded turns at the start of the slide.
        topBar.detailLeft = detail.view.convert(detail.view.bounds, to: nil).minX
        followCards(animated: false)
    }

    // MARK: Palette

    private func showPalette(_ open: Bool) {
        if open, palette == nil {
            let view = PaletteView(app: app, ui: ui)
            present(view)
            view.focus()
            palette = view
        } else if !open, let view = palette {
            palette = nil
            dismiss(view)
            detail.focusComposer()
        }
    }

    /// Another machine's folders, for a new conversation there or a conversation moved there.
    private func showFolders(_ request: FolderRequest?) {
        if let request, folderPicker == nil, let host = app.host(request.host) {
            let view = FolderPicker(ui: ui, host: host, request: request)
            present(view)
            folderPicker = view
        } else if request == nil, let view = folderPicker {
            folderPicker = nil
            dismiss(view)
            detail.focusComposer()
        }
    }

    /// Fades in over the window, over the conversation's column rather than the window's middle.
    private func present(_ view: OverlayView) {
        view.frame = split.view.bounds
        view.autoresizingMask = [.width, .height]
        view.alphaValue = 0
        view.column = conversationColumn
        split.view.addSubview(view)
        view.appear()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = Theme.quickDuration
            view.animator().alphaValue = 1
            // The top row is not under the shade; it steps back with the rest.
            topBar.animator().alphaValue = 0.4
        }
    }

    private func dismiss(_ view: OverlayView) {
        NSAnimationContext.runAnimationGroup { context in
            context.duration = Theme.quickDuration
            view.animator().alphaValue = 0
            topBar.animator().alphaValue = 1
        } completionHandler: {
            MainActor.assumeIsolated { view.removeFromSuperview() }
        }
    }

    // MARK: Errors

    private func alert(_ message: String) {
        guard !alerting, let window else { return }
        alerting = true
        let alert = NSAlert()
        // What went wrong is the title itself, not under a word that says only that something did.
        alert.messageText = message
        alert.addButton(withTitle: String(localized: "好"))
        // An error that came while this one was up is shown next, not cleared with it.
        alert.beginSheetModal(for: window) { [weak self] _ in
            guard let self else { return }
            self.alerting = false
            if self.app.lastError == message { self.app.lastError = nil } else if let next = self.app.lastError { self.alert(next) }
        }
    }

    // MARK: What the window's text does

    func openLink(_ link: String) {
        if !OpenWith.isAddress(link), let resource = previewResource(link, any: true) { preview(resource) } else { OpenWith.openLink(link, app: app) }
    }

    func previewLink(_ link: String) -> (() -> Void)? {
        guard let resource = previewResource(link, any: true) else { return nil }
        return { [weak self] in self?.preview(resource) }
    }

    func quote(_ passage: String) { detail.quote(passage) }

    func askAside(_ passage: String) { cards.ask(quote: passage) }

    var translate: ((String, NSView?) -> Void)? { detail.translate }
}

/// The columns float on the ground with edges of their own, so the dividers between them are
/// not drawn; they can still be dragged.
private final class UndividedSplitView: NSSplitView {
    override var dividerColor: NSColor { .clear }
}
