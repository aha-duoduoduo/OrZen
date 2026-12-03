import AppKit
import OrZenKit
import SwiftUI

/// The conversation or the new-conversation page, with the composer floating at the bottom.
/// Text slides under the title and toward the composer and fades out there. The last few
/// conversations shown keep their transcripts, built and drawn, so switching back to one only
/// shows it.
@MainActor
final class DetailController: NSViewController {
    private static let keptTranscripts = 6

    private let app: AppModel
    private let ui: WindowState
    /// Asks the window to open the subagent panel, from a transcript's line of subagents.
    var onShowAgents: (() -> Void)?
    /// Newest last; only the last one shown is laid out, the others are hidden as they were.
    private var transcripts: [(id: String, controller: TranscriptController)] = []
    /// Built ahead for the pointer and not shown yet: at most two, and the first to go.
    private var ahead: [String] = []
    private static let keptAhead = 2
    var shown: TranscriptController?
    /// Opened but still empty, waiting for the Host while the one before stays on screen.
    private var arriving: TranscriptController?
    let composer: ComposerView
    /// Made the first time it opens: making it took some 5 ms of the window opening.
    private var findBar: FindBar?
    private let down = DownButton()
    /// Kept once made, but out of the view tree while a conversation shows: hidden, it was still
    /// laid out and drawn at every step of a window resize or full-screen change.
    private var newPage: NSHostingView<NewConversationView>?
    private var observing: Observing?
    private var prefetching: Observing?
    private var finding: Observing?
    private var transcriptInsets = NSEdgeInsets()
    private var fades = TranscriptFades()
    /// Where the cards over the conversation start, in this view's coordinates.
    private var coveredFrom: CGFloat?

    init(app: AppModel, ui: WindowState) {
        self.app = app
        self.ui = ui
        composer = ComposerView(app: app, ui: ui)
        super.init(nibName: nil, bundle: nil)
        // Made now, before the window: the conversation it opens with is bound here, and its text
        // laid out off the main thread while the window is built (`TranscriptController.openNow`).
        loadViewIfNeeded()
    }
    required init?(coder: NSCoder) { fatalError() }

    override func loadView() {
        let root = DetailRootView()
        root.dropTarget = composer
        root.registerForDraggedTypes([.fileURL, .png, .tiff])
        root.addSubview(composer)
        root.addSubview(composer.suggestions)
        down.alphaValue = 0
        down.isHidden = true
        down.action = { [weak self] in self?.shown?.goToBottom() }
        root.addSubview(down)
        root.onLayout = { [weak self] in self?.place() }
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        composer.onResize = { [weak self] in self?.view.needsLayout = true }
        composer.onSend = { [weak self] in self?.shown?.follow() }
        composer.onFly = { [weak self] words, frame, shown in
            guard let self, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return nil }
            return SendFlightView(words: words, at: self.view.convert(frame, from: nil), in: self.view,
                                  transcript: { [weak self] in self?.shown }, shown: shown).land
        }
        observing = Observing { [weak self] in self?.show() }
        prefetching = Observing { [weak self] in self?.prefetch() }
        // Kept by the conversation's transcript until it shows: one not on this device yet shows
        // only once its text arrives.
        finding = Observing { [weak self] in
            guard let self, let pending = self.ui.findOnOpen else { return }
            self.ui.findOnOpen = nil
            let transcript = self.transcript(for: pending.id)
            transcript.pendingFind = pending.query
            if transcript === self.shown { self.findPending() }
        }
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
        // A new text size waits for the open conversation's layout, to show with it.
        FontScale.shared.leader = { [weak self] scale in self?.shown?.lead(scale) ?? false }
    }

    @objc private func fontScaleChanged() {
        place()
    }

    func focusComposer() { composer.focus() }

    /// The composer's controls for the window's top right.
    var topControls: ConversationControls { composer.topControls }

    // MARK: Finding

    /// Files for the message being written, chosen in an open panel.
    func addFiles() { composer.chooseFiles() }

    /// Opens the find bar over the conversation, or moves to the next or previous match when it
    /// is open and `step` is given.
    func find(_ step: Int?) {
        guard let shown, app.current != nil else { return }
        let findBar = makeFindBar()
        if let step, !findBar.isHidden, !findBar.query.isEmpty { return shown.moveMatch(step) }
        findBar.isHidden = false
        shown.onMatches = { [weak self] count, current in self?.findBar?.show(count: count, current: current) }
        place()
        findBar.focus()
        // Empty too: the transcript knows the bar is open (its message marks step aside).
        shown.find(findBar.query)
    }

    private func makeFindBar() -> FindBar {
        if let findBar { return findBar }
        let bar = FindBar()
        bar.isHidden = true
        bar.onQuery = { [weak self] query in self?.shown?.find(query) }
        bar.onMove = { [weak self] step in self?.shown?.moveMatch(step) }
        bar.onClose = { [weak self] in self?.closeFind() }
        view.addSubview(bar)
        findBar = bar
        return bar
    }

    private func closeFind() {
        guard let findBar, !findBar.isHidden else { return }
        findBar.isHidden = true
        shown?.find(nil)
        shown?.onMatches = nil
        place()
        composer.focus()
    }

    /// Closed transcripts, hidden, taken out of the window once a second has passed with no other
    /// one opened or built ahead (`settle`): taking one out of the window at once took some 4 ms of
    /// the pass that built another one ahead for the pointer, and a second later it fell on the
    /// frames of the next click. Kept till then, as their tables hold them only weakly. Text
    /// arriving in the one shown does not put it off, or an answer being written would keep them
    /// for as long as it runs.
    private var leaving: [TranscriptController] = []
    private var settling: Timer?

    private func settle() {
        settling?.invalidate()
        guard !leaving.isEmpty else { return }
        settling = Timer.scheduledTimer(withTimeInterval: 1, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                for controller in self.leaving { controller.scrollView.removeFromSuperview() }
                self.leaving = []
            }
        }
    }

    private func show() {
        if let current = app.current {
            let transcript = transcript(for: current.id)
            if transcript !== shown {
                settle()
                transcript.scrollView.frame = transcriptFrame
                transcript.setInsets(transcriptInsets, fades: fades)
            }
            if newPage?.superview != nil { crossFade() }
            newPage?.removeFromSuperview()
            transcript.bind(model: current.host.open(current.id), host: current.host, app: app,
                            agentsKey: current.host.agents.map(\.id).joined(separator: ","))
            guard transcript !== shown else {
                arriving = nil
                return
            }
            // A conversation not on this device yet has no text until the Host answers, usually
            // within a tenth of a second. The one before stays until then, not an empty page.
            if transcript.isEmpty, shown != nil {
                guard arriving !== transcript else { return }
                arriving = transcript
                transcript.onFirstRows = { [weak self, weak transcript] in
                    if let transcript { self?.arrive(transcript) }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self, weak transcript] in
                    if let transcript { self?.arrive(transcript) }
                }
            } else {
                arriving = nil
                reveal(transcript)
            }
        } else {
            arriving = nil
            if shown != nil { crossFade(); settle() }
            shown?.scrollView.isHidden = true
            shown?.onAway = nil
            shown = nil
            showDown(false, animated: false)
            let page = newPage ?? NSHostingView(rootView: NewConversationView(app: app, ui: ui))
            if newPage == nil {
                // The page centers in the whole area, under the title too, as the design draws it.
                page.safeAreaRegions = []
                newPage = page
            }
            if page.superview == nil {
                page.frame = view.bounds
                view.addSubview(page, positioned: .below, relativeTo: composer)
            }
        }
    }

    /// The new-conversation page and a conversation are two pages: one gives way to the other over
    /// a moment. One conversation to another changes at once.
    private func crossFade() {
        let fade = CATransition()
        fade.type = .fade
        fade.duration = 0.18
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        view.layer?.add(fade, forKey: "page")
    }

    private func arrive(_ transcript: TranscriptController) {
        guard arriving === transcript else { return }
        arriving = nil
        reveal(transcript)
    }

    private func reveal(_ transcript: TranscriptController) {
        closeFind()
        if let old = shown {
            old.keepPlace()
            old.onAway = nil
            // Clear at once, hidden after the frame: hiding goes through all its views, about a
            // millisecond of the click.
            old.scrollView.alphaValue = 0
            AfterFrame.run { [weak self, weak old] in
                guard let self, let old, old !== self.shown, old.scrollView.alphaValue == 0 else { return }
                old.scrollView.isHidden = true
                old.scrollView.alphaValue = 1
            }
        }
        shown = transcript
        transcript.stopPreparing()
        transcript.scrollView.alphaValue = 1
        transcript.scrollView.isHidden = false
        transcript.cameIntoView()
        transcript.onAway = { [weak self] away in self?.showDown(away, animated: true) }
        showDown(transcript.isAway, animated: false)
        place()
        findPending()
    }

    private func findPending() {
        guard let shown, let query = shown.pendingFind else { return }
        shown.pendingFind = nil
        makeFindBar().query = query
        find(nil)
    }

    /// The way back to the newest fades in over the composer while the conversation is well up,
    /// unless the composer's list of files and commands is open over the same place.
    private func showDown(_ wanted: Bool, animated: Bool) {
        downWanted = wanted
        let shows = wanted && composer.suggestions.isHidden
        guard shows != downShown else { return }
        downShown = shows
        if shows { down.isHidden = false }
        guard animated else {
            down.alphaValue = shows ? 1 : 0
            down.isHidden = !shows
            return
        }
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = Theme.quickDuration
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            down.animator().alphaValue = shows ? 1 : 0
        }, completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, !self.downShown else { return }
                self.down.isHidden = true
            }
        })
    }

    private var downWanted = false
    private var downShown = false

    /// Builds the transcript of the conversation the pointer rests on, or that ⌘K highlights, off
    /// the main thread and hidden, so the click only has to show it.
    private func prefetch() {
        guard case .conversation(let key, let id) = ui.hovered, let host = app.host(key), app.current?.id != id,
              !transcripts.contains(where: { $0.id == id }) else { return }
        settle()
        host.prefetch(id)
        let transcript = transcript(for: id, ahead: true)
        transcript.scrollView.frame = transcriptFrame
        transcript.setInsets(transcriptInsets, fades: fades)
        transcript.bind(model: host.open(id), host: host, app: app, agentsKey: host.agents.map(\.id).joined(separator: ","), ahead: true)
    }

    private func transcript(for id: String, ahead isAhead: Bool = false) -> TranscriptController {
        if let index = transcripts.firstIndex(where: { $0.id == id }) {
            let entry = transcripts.remove(at: index)
            transcripts.append(entry)
            if !isAhead { ahead.removeAll { $0 == id } }
            return entry.controller
        }
        let controller = TranscriptController()
        controller.onShowAgents = { [weak self] in self?.onShowAgents?() }
        controller.scrollView.isHidden = true
        view.addSubview(controller.scrollView, positioned: .below, relativeTo: composer)
        transcripts.append((id, controller))
        if isAhead {
            ahead.append(id)
            while ahead.count > Self.keptAhead, drop(ahead[0], sparing: id) {}
        }
        // The one just made stays: closed at once as the first of `ahead`, every click past the
        // kept ones would build its transcript on the main thread (60 to 120 ms).
        while transcripts.count > Self.keptTranscripts, drop(ahead.first(where: { $0 != id }) ?? transcripts[0].id, sparing: id) {}
        return controller
    }

    /// Closes a kept transcript, unless it is the one on screen, on its way there or `sparing`:
    /// scrolling the sidebar under a resting pointer built one ahead for each row passing, and the
    /// seventh used to close the transcript being read, leaving the page empty. Another one goes
    /// in its place.
    private func drop(_ id: String, sparing: String? = nil) -> Bool {
        let removable = transcripts.indices.filter {
            transcripts[$0].controller !== shown && transcripts[$0].controller !== arriving && transcripts[$0].id != sparing
        }
        guard let index = removable.first(where: { transcripts[$0].id == id }) ?? removable.first else { return false }
        let entry = transcripts.remove(at: index)
        ahead.removeAll { $0 == entry.id }
        let controller = entry.controller
        controller.close()
        controller.stopPreparing()
        controller.scrollView.isHidden = true
        leaving.append(controller)
        settle()
        return true
    }

    /// From the composer to the window's bottom edge: not the 8 the sidebar's panel stands on,
    /// which the user found too close to the edge; a line shared 250 points away is not seen.
    private static let composerBottom: CGFloat = 20
    /// Between the reading column and the cards beside it.
    private static let cardGap: CGFloat = 24

    /// The cards over the conversation start at `x`: the column and the composer move left as far
    /// as they would be under them, then narrow, sliding there over a moment when `animated`.
    func cover(from x: CGFloat?, animated: Bool) {
        guard x != coveredFrom else { return }
        let moving: [NSView] = animated ? [shown?.scrollView, composer, findBar, down].compactMap { $0 } : []
        let before = moving.map { $0.frame.midX }
        let transcript = shown
        transcript?.rewrapsBeforeCardAnimation = coveredFrom == nil && x != nil
        coveredFrom = x
        place()
        transcript?.rewrapsBeforeCardAnimation = false
        // Each slides from where its middle was; the text is laid out once, at its new width.
        for (view, from) in zip(moving, before) {
            if let layer = view.layer { CardMotion.slide(layer, by: CGPoint(x: from - view.frame.midX, y: 0)) }
        }
    }

    /// The width the conversation centers in: all of it, or up to where its column clears the
    /// cards (still the full column if it fits, else as wide as fits, down to a narrow one that
    /// goes under the cards).
    private var room: CGFloat {
        let width = view.bounds.width
        guard let coveredFrom, coveredFrom < width else { return width }
        let clear = coveredFrom - Self.cardGap
        let column = min(Theme.column, width - Theme.columnMargin * 2)
        guard (width + column) / 2 > clear else { return width }
        let full = 2 * clear - Theme.column
        return max(360, full - Theme.columnMargin * 2 >= Theme.column ? full : clear + Theme.columnMargin)
    }

    private var transcriptFrame: CGRect { CGRect(x: 0, y: 0, width: room, height: view.bounds.height) }

    private func place() {
        let bounds = view.bounds
        let top = Theme.topBar
        let composerHeight = composer.fittingHeight
        // The text stops 40 above the composer and fades out over those 40; at the top it fades
        // in over 28 below the title.
        let composerTop = bounds.height - Self.composerBottom - composerHeight
        // With the find bar open, the text starts under it, so the first match can be read too.
        let below = top + (findBar?.isHidden ?? true ? 0 : FindBar.size.height + 8)
        transcriptInsets = NSEdgeInsets(top: below + 16, left: 0, bottom: bounds.height - composerTop + 40, right: 0)
        fades = TranscriptFades(top: below...(below + 28), bottom: (composerTop - 40)...composerTop)
        let room = self.room
        if let shown {
            shown.scrollView.frame = transcriptFrame
            shown.setInsets(transcriptInsets, fades: fades)
        }
        if newPage?.superview != nil { newPage?.frame = bounds }
        let width = min(Theme.column, room - Theme.columnMargin * 2)
        composer.frame = CGRect(x: floor((room - width) / 2), y: bounds.height - Self.composerBottom - composerHeight, width: width, height: composerHeight)
        findBar?.frame = CGRect(x: floor((room - FindBar.size.width) / 2), y: top + 8, width: FindBar.size.width, height: FindBar.size.height)
        let list = composer.suggestions.fittingHeight
        composer.suggestions.frame = CGRect(x: composer.frame.minX, y: composer.frame.minY - 8 - list, width: width, height: list)
        down.frame = CGRect(x: composer.frame.midX - DownButton.size / 2, y: composer.frame.minY - 12 - DownButton.size,
                            width: DownButton.size, height: DownButton.size)
        showDown(downWanted, animated: true)
    }
}

/// Back to the newest, over the composer: Claude's, ChatGPT's and Codex's windows have it.
private final class DownButton: PressView {
    static let size: CGFloat = 30

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        setAccessibilityLabel(String(localized: "回到底部"))
        toolTip = String(localized: "回到底部")
    }
    required init?(coder: NSCoder) { fatalError() }

    override func layout() {
        super.layout()
        layer?.shadowPath = CGPath(ellipseIn: bounds, transform: nil)
        updateShadow()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        updateShadow()
    }

    /// On the light ground a pale circle hardly shows: it is lifted by a soft shadow there.
    private func updateShadow() {
        let light = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .aqua
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = light ? 0.12 : 0
        layer?.shadowRadius = 3
        layer?.shadowOffset = CGSize(width: 0, height: -1)
    }

    override func draw(_ dirtyRect: NSRect) {
        // Opaque, as the panels over the window are: the text it floats over does not show through.
        let ring = NSBezierPath(ovalIn: bounds.insetBy(dx: 0.5, dy: 0.5))
        (hovering ? Theme.pick : Theme.floatFill).setFill()
        ring.fill()
        Theme.line.setStroke()
        ring.lineWidth = 1
        ring.stroke()
        if let arrow = Symbol.image("arrow.down", size: 12, weight: .semibold, color: hovering ? Theme.t1 : Theme.t2) {
            Symbol.draw(arrow, centeredIn: bounds)
        }
    }

}

/// The detail's view, clear over the window's ground, laid out when its size or safe area changes.
private final class DetailRootView: NSView {
    var onLayout: (() -> Void)?
    /// Files or a picture dropped anywhere on the conversation go to the composer, which lights
    /// up as where they land, as Claude's window takes them.
    weak var dropTarget: NSView?

    override var isFlipped: Bool { true }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation { dropTarget?.draggingEntered(sender) ?? [] }
    override func draggingExited(_ sender: NSDraggingInfo?) { dropTarget?.draggingExited(sender) }
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool { dropTarget?.performDragOperation(sender) ?? false }

    override func layout() {
        super.layout()
        onLayout?()
    }
}
