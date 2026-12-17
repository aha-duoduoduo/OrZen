import AppKit
import OrZenKit
import SwiftUI

@MainActor
final class DetailController: NSViewController {
    private static let keptTranscripts = 6

    private let app: AppModel
    private let ui: WindowState
    var onShowAgents: (() -> Void)?
    private var transcripts: [(id: String, controller: TranscriptController)] = []
    /// Built ahead for the pointer and not shown yet: at most two, and the first to go.
    private var ahead: [String] = []
    private static let keptAhead = 2
    var shown: TranscriptController?
    private var arriving: TranscriptController?
    let composer: ComposerView
    private var findBar: FindBar?
    private let down = DownButton()
    private var newPage: NSHostingView<NewConversationView>?
    private var observing: Observing?
    private var prefetching: Observing?
    private var finding: Observing?
    private var transcriptInsets = NSEdgeInsets()
    private var fades = TranscriptFades()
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
        FontScale.shared.leader = { [weak self] scale in self?.shown?.lead(scale) ?? false }
    }

    @objc private func fontScaleChanged() {
        place()
    }

    func focusComposer() { composer.focus() }

    var topControls: ConversationControls { composer.topControls }

    func addFiles() { composer.chooseFiles() }

    func find(_ step: Int?) {
        guard let shown, app.current != nil else { return }
        let findBar = makeFindBar()
        if let step, !findBar.isHidden, !findBar.query.isEmpty { return shown.moveMatch(step) }
        findBar.isHidden = false
        shown.onMatches = { [weak self] count, current in self?.findBar?.show(count: count, current: current) }
        place()
        findBar.focus()
        shown.searching(findBar.query)
    }

    private func makeFindBar() -> FindBar {
        if let findBar { return findBar }
        let bar = FindBar()
        bar.isHidden = true
        bar.onQuery = { [weak self] query in self?.shown?.searching(query) }
        bar.onMove = { [weak self] step in self?.shown?.moveMatch(step) }
        bar.onClose = { [weak self] in self?.closeFind() }
        view.addSubview(bar)
        findBar = bar
        return bar
    }

    private func closeFind() {
        guard let findBar, !findBar.isHidden else { return }
        findBar.isHidden = true
        shown?.searching(nil)
        shown?.onMatches = nil
        place()
        composer.focus()
    }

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
            shown?.isPutAway = true
            shown?.onAway = nil
            shown = nil
            showDown(false, animated: false)
            let page = newPage ?? NSHostingView(rootView: NewConversationView(app: app, ui: ui))
            if newPage == nil {
                page.safeAreaRegions = []
                newPage = page
            }
            if page.superview == nil {
                page.frame = view.bounds
                view.addSubview(page, positioned: .below, relativeTo: composer)
            }
        }
    }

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
            old.isPutAway = true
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
        transcript.isPutAway = false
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
        transcript.isPutAway = true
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

    private static let composerBottom: CGFloat = 20
    private static let cardGap: CGFloat = 24

    func cover(from x: CGFloat?, animated: Bool) {
        guard x != coveredFrom else { return }
        let moving: [NSView] = animated ? [shown?.scrollView, composer, findBar, down].compactMap { $0 } : []
        let before = moving.map { $0.frame.midX }
        let transcript = shown
        transcript?.rewrapsBeforeCardAnimation = coveredFrom == nil && x != nil
        coveredFrom = x
        place()
        transcript?.rewrapsBeforeCardAnimation = false
        for (view, from) in zip(moving, before) {
            if let layer = view.layer { CardMotion.slide(layer, by: CGPoint(x: from - view.frame.midX, y: 0)) }
        }
    }

    #if ORZEN_TEST_HOOKS
    var textPlace: Double { shown?.scrollView.layer.map { Double(($0.presentation() ?? $0).frame.midX) } ?? 0 }
    #endif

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
        let composerTop = bounds.height - Self.composerBottom - composerHeight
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
        liftOnLight(CGPath(ellipseIn: bounds, transform: nil))
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsLayout = true
    }

    override func draw(_ dirtyRect: NSRect) {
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
