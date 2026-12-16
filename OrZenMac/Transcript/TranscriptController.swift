import AppKit
import OrZenKit
import SwiftUI

/// Where the transcript's text fades, in its own coordinates from the top: in over `top`, out
/// over `bottom`.
struct TranscriptFades: Equatable {
    var top: ClosedRange<CGFloat> = 0...0
    var bottom: ClosedRange<CGFloat> = 0...0
}

/// The conversation's text: an `NSTableView` that only builds the rows on screen, with every
/// row's height measured once and cached (`TranscriptRows`, shared with the phone). The table's
/// first row is the space above a short conversation, so a row's own index is one less than its
/// table row. Scrolling and the place on screen are in `TranscriptScroll.swift`, applying a build
/// in `TranscriptBuild.swift`, the find bar's search in `OrZenShared/Transcript/TranscriptFind.swift`.
@MainActor
final class TranscriptController: TranscriptRows, NSTableViewDataSource, NSTableViewDelegate {
    let scrollView = TranscriptScrollView()
    let table = NSTableView()
    /// Called once when the first rows arrive.
    var onFirstRows: (() -> Void)?
    /// The line of an agent's subagents was clicked: the window opens its subagent panel.
    var onShowAgents: (() -> Void)?
    /// Words to find once this conversation shows: it was opened from a message ⌘K found.
    var pendingFind: String?
    var isEmpty: Bool { rows.isEmpty }
    private(set) var insets = NSEdgeInsets()
    private(set) var fades = TranscriptFades()
    let fadeMask = CALayer()
    let fade = CAGradientLayer()
    /// Keeps the scroller's column out of the fade.
    let scrollerColumn = CALayer()
    var spacer: CGFloat = 1
    /// The space above as it shows: on its way to `spacer` over a moment (`updateSpacer`).
    lazy var shownSpacer = Glide(1) { [weak self] in self?.spacerMoved() }
    /// The place on its way to the foot as the answer arrives (`glideToBottom`): the same spring,
    /// so a long conversation and a short one move alike.
    lazy var place = Glide(0) { [weak self] in self?.placeMoved() }
    /// The rows' height, without the space above, as last measured.
    var contentHeight: CGFloat = 0
    /// How much of their foot the space above was worked out without (`StreamPacer.lift`).
    var shownLift: CGFloat = 0
    /// The reader's hand is scrolling, or the scrolling it began goes on.
    var scrolling = false
    /// Changes that came while nobody sees the window, until they are laid out.
    private var unseenChange: Timer?
    /// Text chosen across rows.
    private(set) lazy var selection = TranscriptSelection(controller: self)
    /// Under chosen words, what can be done with them; made the first time words are chosen.
    private(set) var existingPassageBar: PassageBar?
    var passageBar: PassageBar {
        if let existingPassageBar { return existingPassageBar }
        let bar = PassageBar()
        bar.isHidden = true
        bar.onQuote = { [weak self] in self?.takeChosen { $0.quote($1) } }
        bar.onAside = { [weak self] in self?.takeChosen { $0.askAside($1) } }
        scrollView.addSubview(bar)
        existingPassageBar = bar
        return bar
    }
    #if ORZEN_TEST_HOOKS
    private static let expandSteps = ProcessInfo.processInfo.arguments.contains("-OrZenExpandSteps")
    #else
    private static let expandSteps = false
    #endif
    /// Built ahead: the rows are made, hidden, when the first build lands.
    private var rowsAhead = false
    /// The first build, begun before the view had a width (`openNow`).
    var early: EarlyBuild?
    /// Rows put in between others that fade in once their room is there: shown at once when the
    /// table changes again first, so a row view it reuses meanwhile is never left unseen.
    var appearing: [NSView] = []
    /// Which making of the rows ahead is under way (`prepareRows`); a new one or showing ends it.
    private var preparing = 0
    /// Your messages down the left margin of a long conversation.
    let rail = PromptRail()
    var far = FarPrompts()
    /// The scroll bar down the right edge: the app's own, thinner than the system's.
    let thumb = ScrollThumb()
    private var agentsKey = ""
    /// The turn under the pointer: its answer's actions show.
    var hoveredTurn: String?
    /// Your message's row while it flies in from the composer: its bubble waits out of sight.
    var flying: String? { didSet { if flying != oldValue { holdFlying() } } }

    override init() {
        super.init()
        columnWidth = Theme.column
        opensAll = Self.expandSteps
        let column = NSTableColumn(identifier: .init("main"))
        column.resizingMask = .autoresizingMask
        table.addTableColumn(column)
        table.headerView = nil
        table.intercellSpacing = .zero
        table.backgroundColor = .clear
        table.selectionHighlightStyle = .none
        table.usesAutomaticRowHeights = false
        table.gridStyleMask = []
        table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle
        table.style = .plain
        table.allowsColumnReordering = false
        table.focusRingType = .none
        table.dataSource = self
        table.delegate = self

        scrollView.documentView = table
        scrollView.wantsLayer = true
        scrollView.drawsBackground = false
        scrollView.hasVerticalScroller = false
        scrollView.automaticallyAdjustsContentInsets = false
        scrollView.contentView.postsBoundsChangedNotifications = true
        scrollView.postsFrameChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: scrollView.contentView)
        NotificationCenter.default.addObserver(self, selector: #selector(resized), name: NSView.frameDidChangeNotification, object: scrollView)
        NotificationCenter.default.addObserver(self, selector: #selector(userScrolled), name: NSScrollView.didLiveScrollNotification, object: scrollView)
        NotificationCenter.default.addObserver(self, selector: #selector(scrollingEnded), name: NSScrollView.didEndLiveScrollNotification, object: scrollView)
        NotificationCenter.default.addObserver(self, selector: #selector(sightChanged), name: NSWindow.didMiniaturizeNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(sightChanged), name: NSWindow.didDeminiaturizeNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(sightChanged), name: NSApplication.didHideNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(sightChanged), name: NSApplication.didUnhideNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(sightChanged), name: NSWorkspace.activeSpaceDidChangeNotification, object: nil)

        scrollView.addSubview(rail)
        rail.onPick = { [weak self] id in self?.jump(to: id) }
        scrollView.addSubview(thumb)
        thumb.onDrag = { [weak self] value in self?.drag(to: value) }
        table.addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
                                             owner: self, userInfo: nil))
        wordFade.view = table
        wordFade.draw = { [weak self] ids, now in self?.drawWords(of: ids, at: now) }
        #if ORZEN_TEST_HOOKS
        // A test in the background picks from the menu of the last of your messages by the item's
        // title, posted as `orzen.test.messageMenu`: the menu itself takes the keyboard while open.
        DistributedNotificationCenter.default().addObserver(forName: .init("orzen.test.messageMenu"), object: nil, queue: .main) { [weak self] note in
            let title = note.object as? String
            MainActor.assumeIsolated { self?.pickInLastMessage(title) }
        }
        #endif
    }

    #if ORZEN_TEST_HOOKS
    private func pickInLastMessage(_ title: String?) {
        // Conversations opened before stay in the window, hidden.
        guard scrollView.window != nil, !scrollView.isHidden, let index = rows.lastIndex(where: { if case .user = $0.content { true } else { false } }),
              let cell = table.view(atColumn: 0, row: index + 1, makeIfNecessary: true) as? BubbleCell,
              let item = cell.onMenu?()?.items.first(where: { $0.title == title && $0.isEnabled }), let action = item.action else { return }
        NSApp.sendAction(action, to: item.target, from: item)
    }
    #endif

    // MARK: The pointer over an answer

    @objc func mouseMoved(with event: NSEvent) {
        let point = table.convert(event.locationInWindow, from: nil)
        let index = table.row(at: point)
        hover(index > 0 && index <= rows.count ? rows[index - 1].turnId : nil)
    }

    @objc func mouseExited(with event: NSEvent) { hover(nil) }
    @objc func mouseEntered(with event: NSEvent) {}

    /// The answer's actions of the turn under the pointer show; the last answer's always do.
    private func hover(_ turn: String?) {
        guard turn != hoveredTurn else { return }
        hoveredTurn = turn
        let visible = table.rows(in: table.visibleRect)
        for index in visible.location..<NSMaxRange(visible) where index > 0 && index <= rows.count {
            guard case .actions(let actions) = rows[index - 1].content,
                  let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? ActionsCell else { continue }
            cell.show(actions.last || actions.turnId == turn, animated: true)
        }
    }

    // MARK: Binding

    func setInsets(_ new: NSEdgeInsets, fades: TranscriptFades) {
        if fades != self.fades {
            self.fades = fades
            updateFade()
        }
        placeThumb()
        placeRail()
        guard new.top != insets.top || new.bottom != insets.bottom else { return }
        // Not following the foot, what is on screen stays where it is as the room around it
        // changes (the composer growing as a turn starts, the find bar opening).
        let spot = pinned ? nil : onScreen()
        insets = new
        scrollView.contentInsets = new
        updateSpacer(keep: !pinned)
        if pinned { scrollToBottom() } else if let spot { restore(spot) }
    }

    override var requestedColumnWidth: CGFloat {
        guard scrollView.bounds.width > 0 else { return columnWidth }
        return min(Theme.column, max(240, scrollView.bounds.width - Theme.columnMargin * 2))
    }

    /// Opening the cards changes the width just once, before the animation. A short transcript
    /// can rewrap there rather than rebuilding visible rows while the deck is on its way in.
    var rewrapsBeforeCardAnimation = false

    /// `ahead` is for a conversation that may open soon: it is built off the main thread, and its
    /// rows are made once the build lands, so resting on it never holds up the main thread.
    func bind(model: ConversationModel, host: HostModel, app: AppModel, agentsKey: String, ahead: Bool = false) {
        self.host = host
        self.app = app
        let agentsChanged = agentsKey != self.agentsKey
        self.agentsKey = agentsKey
        guard model !== self.model else {
            if agentsChanged { scheduleBuild() }
            return
        }
        early = nil
        far = FarPrompts()
        change(to: model)
        wordFade.reset()
        if ahead {
            pinned = model.scrollAnchor?.atBottom ?? true
            rowsAhead = true
            scheduleBuild()
        } else {
            openNow()
        }
    }

    /// Creates, lays out and draws the rows that will be on screen while the transcript is out of
    /// sight: a hidden table makes no rows and a hidden view draws nothing, so it shows, clear,
    /// and hides once its rows are drawn. Showing it later only shows what is drawn: drawing a
    /// transcript's text when it showed held a click for 5 to 7 ms. The rows come a part of the
    /// screen at a time, one part a frame, the view that much taller each time: made and drawn at
    /// once, a screenful held the main thread 16 to 40 ms while the pointer rested on its
    /// conversation. The first part is the smallest, as the table's first layout comes with it.
    /// Shown before it is done, it takes its full height and the rest are made then.
    func prepareRows() {
        guard scrollView.isHidden else { return }
        preparing += 1
        scrollView.alphaValue = 0
        scrollView.isHidden = false
        prepareRows(part: 0, frame: scrollView.frame, run: preparing)
    }

    /// How much of the screen's rows each part has made by its end.
    private static let parts: [CGFloat] = [0.2, 0.6, 1]

    private func prepareRows(part: Int, frame: CGRect, run: Int) {
        let room = max(0, frame.height - insets.top - insets.bottom)
        var partial = frame
        let last = part == Self.parts.count - 1
        if !last { partial.size.height = insets.top + insets.bottom + (room * Self.parts[part]).rounded() }
        scrollView.frame = partial
        scrollView.layoutSubtreeIfNeeded()
        // The first part is made between frames and committed with the next; each later one is
        // made as the display calls for a frame and committed with it.
        AfterFrame.run(frames: part == 0 ? 2 : 1) { [weak self] in
            // Shown meanwhile, at its full height, it is clear no more.
            guard let self, self.preparing == run, self.scrollView.alphaValue == 0, !self.scrollView.isHidden else { return }
            if !last { return self.prepareRows(part: part + 1, frame: frame, run: run) }
            self.scrollView.isHidden = true
            self.scrollView.alphaValue = 1
        }
    }

    /// Shown: rows still being made ahead stop being made a part at a time.
    func stopPreparing() { preparing += 1 }

    // MARK: Applying a build

    override func apply(_ prepared: PreparedLayout, initial: Bool) {
        // The first rows, here or from the background, open at the place kept with the model.
        let initial = initial || rows.isEmpty
        let rewrapped = prepared.width != columnWidth || prepared.fontScale != fontScale
        // What a catch-up brought, or what came out of sight, is there at once: nothing moves in.
        let quiet = initial || prepared.quiet
        // A row the person just opened or closed stays where it is; otherwise what is on screen does.
        let holding = heldRow(prepared, initial: initial)
        let anchor = initial ? model?.scrollAnchor.map(OnScreen.init) : holding ?? onScreen()
        // Before the rows change: a table getting shorter pulls the place up with it.
        let origin = clip.bounds.origin.y
        let oldFoot = contentHeight + spacer - clip.bounds.height + insets.bottom
        let oldSpacer = spacer
        let previous = rows
        let previousHeights = rowHeights, previousBlanks = rowPlaces.blanks
        // Words changing language are rewritten in place: what shows now is kept as a picture
        // to go ahead of the new words.
        let rewritten = rewriting
        rewriting = []
        let before = initial || rewritten.isEmpty ? [:] : snapshot(rewritten)
        columnWidth = prepared.width
        fontScale = prepared.fontScale
        keep(prepared)
        wordFade.take(prepared.path)
        // Before the table takes the rows, so every one made for the build is marked as it should be.
        let matchShown = found.current
        noteFound()
        // The Host's record took the place of the message shown while it went: the flight goes on to it.
        if let flying, index(of: flying) == nil { self.flying = model?.recordOf[flying] }
        // Rewrapping or inserting above the reader moves the visible range before its anchor is
        // restored. Keep the table hidden across both changes so it makes only the final views.
        let above = !initial && (previousBlanks.map(\.start) != rowPlaces.blanks.map(\.start) || rows.count > previous.count && previous.first?.id != rows.first?.id)
        let temporarilyHidden = (above || rewrapped) && !table.isHidden
        if temporarilyHidden { table.isHidden = true }
        defer { if temporarilyHidden { table.isHidden = false } }
        if initial || rewrapped {
            table.reloadData()
        } else {
            update(from: previous, heights: previousHeights, indexes: prepared.rowIndexes, rising: holding == nil && !quiet, easing: !before.isEmpty)
        }
        measureAllRows()
        if !before.isEmpty { rewrite(rewritten, from: before) }
        showWaiting()
        let following = pinned && holding == nil
        updateSpacer(easing: !quiet && !rewrapped, keep: !initial && !following)
        if initial, !pinned, let anchor, !anchor.rows.contains(where: { index(of: $0.id) != nil }), model?.hasMoreBefore == true || model?.records.isSectioned == true {
            pendingAnchor = anchor
        }
        if following {
            // A conversation opening is at its foot at once, and so is one caught up.
            if quiet || rewrapped {
                scrollToBottom()
            } else if !before.isEmpty, spacer <= 1, oldSpacer <= 1 {
                easeToFoot(from: origin)
            } else {
                followFoot(previous: previous, heights: previousHeights, origin: origin, oldFoot: oldFoot, oldSpacer: oldSpacer)
            }
        } else if let pending = pendingAnchor, pending.rows.contains(where: { index(of: $0.id) != nil }) {
            pendingAnchor = nil
            restore(pending)
        } else if let anchor {
            restore(anchor)
        }
        if holding != nil {
            pinned = isAtBottom
            updateAway()
        }
        if found.query != nil {
            if matchShown != found.current { markFound(Set([matchShown, found.current].compactMap { $0?.row })) }
            goOn()
        }
        scrollToUnread()
        if rowsAhead, !rows.isEmpty {
            rowsAhead = false
            if scrollView.isHidden { prepareRows() }
        }
        // The rows' height may have changed where the place did not.
        syncScroller()
        if rewrapped { placeRail() }
        updateRail()
        if previous.isEmpty, !rows.isEmpty, let onFirstRows {
            self.onFirstRows = nil
            onFirstRows()
        }
        sectionsBuilt()
        fetchFarPrompts()
    }

    /// What is on screen; a change that takes the top row away keeps the next one where it was.
    override func onScreen() -> OnScreen? {
        guard !rows.isEmpty else { return nil }
        let top = clip.bounds.origin.y + insets.top
        let visible = table.rows(in: NSRect(x: 0, y: top, width: 1, height: max(1, clip.bounds.height - insets.top - insets.bottom)))
        var shown: [(id: String, offset: CGFloat)] = []
        if visible.length > 0 {
            for index in visible.location..<NSMaxRange(visible) where index > 0 && index <= rows.count {
                shown.append((rows[index - 1].id, table.rect(ofRow: index).minY - top))
                if shown.count == 32 { break }
            }
        }
        if shown.isEmpty, let last = rows.last { shown = [(last.id, 0)] }
        let first = index(of: shown[0].id)
        return OnScreen(rows: shown, turnId: first.flatMap { rows[$0].turnId }, atBottom: isAtBottom,
                        section: first.flatMap { share(ofRow: $0, offset: shown[0].offset) })
    }

    override func visibleRows() -> VisibleRows? {
        let height = clip.bounds.height - insets.top - insets.bottom
        guard !rows.isEmpty, height > 0, !scrollView.isHidden else { return nil }
        let visible = table.rows(in: NSRect(x: 0, y: clip.bounds.origin.y + insets.top, width: 1, height: height))
        guard visible.length > 0 else { return nil }
        // The table's first row is the space above.
        let first = max(0, visible.location - 1)
        return VisibleRows(rows: first..<max(first, min(rows.count, NSMaxRange(visible) - 1)), height: height)
    }

    override func topRowIndex() -> Int { visibleRows()?.rows.lowerBound ?? 0 }

    override var isMoving: Bool {
        #if ORZEN_TEST_HOOKS
        if ScaleProbe.isMoving { return true }
        #endif
        return scrolling || place.isMoving || flying != nil
    }

    override var chosenRows: ClosedRange<Int>? { selection.chosenRows }

    override func onScreen(row id: String) -> OnScreen? {
        guard let index = index(of: id) else { return onScreen() }
        let row = (id: id, offset: table.rect(ofRow: index + 1).minY - (clip.bounds.origin.y + insets.top))
        let others = onScreen()?.rows ?? []
        return OnScreen(rows: [row] + others, turnId: rows[index].turnId, atBottom: false)
    }

    override var pixelScale: CGFloat { table.window?.backingScaleFactor ?? 2 }

    /// Shown, in a window on screen in the space in front, the app not hidden. Not whether other
    /// windows cover it: a window of the app's own laid over the whole main window made the system
    /// count the main window covered while the person looked at it, and no answer moved in.
    override var isSeen: Bool {
        guard let window = scrollView.window, !scrollView.isHiddenOrHasHiddenAncestor, scrollView.alphaValue > 0 else { return false }
        #if ORZEN_TEST_HOOKS
        if ScaleProbe.isOn { return true }
        #endif
        return window.isVisible && !window.isMiniaturized && window.isOnActiveSpace && !NSApp.isHidden
    }

    /// The window put away, the app hidden, another space in front: what is on its way shows in full.
    @objc private func sightChanged(_ note: Notification) {
        if let window = note.object as? NSWindow, window !== scrollView.window { return }
        if !isSeen { leftSight() } else if unseenChange != nil { buildUnseen() }
    }

    /// Nobody sees the window: what comes is laid out once a second, and as it is seen again.
    override func recordsChanged() {
        #if ORZEN_TEST_HOOKS
        if ScaleProbe.isOn { return scheduleBuild() }
        #endif
        guard let window = scrollView.window, !isSeen, window.isMiniaturized || NSApp.isHidden || !window.isOnActiveSpace else { return scheduleBuild() }
        guard unseenChange == nil else { return }
        unseenChange = Timer.scheduledTimer(withTimeInterval: 1, repeats: false) { [weak self] _ in MainActor.assumeIsolated { self?.buildUnseen() } }
    }

    private func buildUnseen() {
        unseenChange?.invalidate()
        unseenChange = nil
        scheduleBuild()
    }

    @objc private func fontScaleChanged() {
        guard !showingLead else { return }
        early = nil
        scheduleBuild()
    }

    override func lead(_ scale: CGFloat) -> Bool {
        early = nil
        return super.lead(scale)
    }

    /// The running turn's clock.
    override func tick() {
        guard !scrollView.isHiddenOrHasHiddenAncestor else { return }
        let visible = table.rows(in: table.visibleRect)
        guard visible.length > 0 else { return }
        for index in visible.location..<(visible.location + visible.length) where index > 0 && index <= rows.count {
            guard case .header(let header) = rows[index - 1].content, case .running = header.phase,
                  let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? LineCell else { continue }
            cell.update(RowText.header(header))
        }
    }

    /// A picture arrived: rows whose height depends on it are measured again, and those showing
    /// media now show it, also when their height stays. One playing keeps its place.
    override func imageArrived() {
        scheduleBuild()
        let visible = table.rows(in: table.visibleRect)
        var showing = IndexSet()
        for index in visible.lowerBound..<visible.upperBound where index > 0 && index <= rows.count {
            guard case .block(.media(let refs)) = rows[index - 1].content else { continue }
            if refs.contains(where: { MediaItem.key($0, scope: imageScope) == MediaPlayback.shared.key }) { continue }
            showing.insert(index)
        }
        if !showing.isEmpty { table.reloadData(forRowIndexes: showing, columnIndexes: [0]) }
    }

    // MARK: NSTableView

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count + 1 }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat { height(ofRow: row) }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }

    /// A table row's height: the space above, or a row's.
    func height(ofRow index: Int) -> CGFloat {
        index > 0 ? rowHeights[index - 1] : max(1, (shownSpacer.value * pixelScale).rounded() / pixelScale)
    }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row index: Int) -> NSView? {
        guard index > 0 else { return reuse(SpacerCell.self, tableView) }
        let row = rows[index - 1]
        let cell = makeCell(row, at: index, tableView)
        cell.faded = row.faded
        selection.apply(to: cell, tableRow: index)
        cell.highlight(found.query, current: found.current?.row == row.id ? found.current?.occurrence : nil)
        if let bubble = cell as? BubbleCell { bubble.held = row.id == flying }
        // After the marks of a search, which take the passing colors away.
        if let text = cell as? TextCell { text.textView.show(arriving: wordFade.shown(row.id)) }
        return cell
    }

    func reuse<Cell: NSView>(_ type: Cell.Type, _ tableView: NSTableView) -> Cell {
        let identifier = NSUserInterfaceItemIdentifier(String(describing: type))
        if let cell = tableView.makeView(withIdentifier: identifier, owner: nil) as? Cell { return cell }
        let cell = Cell(frame: .zero)
        cell.identifier = identifier
        return cell
    }

}
