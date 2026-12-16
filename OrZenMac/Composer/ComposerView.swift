import AppKit
import OrZenKit
import SwiftUI

/// The composer at the bottom of a conversation and of the new-conversation page, a glass box:
/// files to send, the field, add, the agent's model with its effort, and send or stop. One line
/// fits in a capsule, add and the model beside the text; more opens it into a rounded box with
/// the text across it and the buttons under it, the box growing and changing shape over a moment.
/// The effort, clicked, turns the whole box into its bar; the harness, into the strip of
/// harnesses, models, files and permissions (`ModelStrip`). Where it runs, its permission, its
/// context and the agent's own status are at the window's top right (`topControls`). Each
/// conversation keeps its own unsent text and files; files come from the add button, pasting and
/// dropping. Menus are built when they open.
@MainActor
final class ComposerView: NSView {
    /// The composer's height changed, or its suggestions.
    var onResize: (() -> Void)?
    /// Shown above the composer while a message starts with `/` or a word with `@`; the detail
    /// places it.
    let suggestions = SuggestionListView()
    /// A message went out from here.
    var onSend: (() -> Void)?
    /// A message sent: the words as the field showed them, where they were in the window, and what
    /// to do once the message shows in the conversation (the field empties then, under the flying
    /// words). What it gives back is told the row the message shows by, once it shows (in a new
    /// conversation, once the Host has made it), or nil when it did not go. Nil: nothing flies.
    var onFly: ((NSImage, CGRect, @escaping () -> Void) -> ((String?) -> Void)?)?

    var fittingHeight: CGFloat { boxHeight }
    /// One row: the buttons with 8 around them, or taller when larger text needs more room, a capsule.
    private static var rowHeight: CGFloat { max(Theme.composerControl + 16, ComposerField.line + 24) }
    static var radius: CGFloat { rowHeight / 2 }
    /// The text's inset from the box's sides once it has a row of its own.
    private static let textInset: CGFloat = 16
    private var boxHeight: CGFloat {
        guard bar == nil, twoRows else { return Self.rowHeight }
        return extrasHeight + 12 + field.height + 8 + Theme.composerControl + 8
    }
    /// Above the text: the questions asked, the messages waiting, the edit's line and the files.
    private var extrasHeight: CGFloat {
        requestHeight(width: bounds.width) + queue.height + (editBanner.isHidden ? 0 : EditBanner.height) + (attachments.isEmpty ? 0 : tray.height + 8)
            + (quotes.isEmpty ? 0 : quoteTray.height + 8)
    }

    let app: AppModel
    /// The window's own state: another machine's folders open over it from here.
    let ui: WindowState
    /// Glass or frost as tuned in settings (`MaterialTuning`).
    let surface = MaterialView(.composer)
    let box = FlippedView()
    let field = ComposerField()
    let queue = QueueTray()
    let tray = AttachmentTray()
    /// Passages quoted from the transcript, each with its note.
    let quoteTray = QuoteTray()
    let editBanner = EditBanner()
    let send = RoundButton()
    let harness = HarnessChip()
    let effortWord = EffortWord()
    let fast = FastToggle()
    let effortBar = EffortBar()
    let strip = ModelStrip()
    /// Where it runs, its permission, its context and the agent's status, for the window's top right.
    let topControls = ConversationControls()
    lazy var morph = ComposerMorph(owner: self)
    /// The text has a row of its own, the buttons under it.
    var twoRows = false
    /// The bar the whole composer turned into: the effort's or the harness's strip.
    var bar: NSView?
    private var effortOpen: Bool { bar === effortBar }
    /// A bar folding back into its word or button.
    var foldingBack: NSView?
    /// What was written changed: the next layout moves the pieces rather than placing them.
    var morphNext = false
    var laidOutWidth: CGFloat = 0
    var laidOutHeight: CGFloat = 0
    var outsideClicks: Any?
    var observing: Observing?
    /// The agent's request asked at the top of the box (`ComposerRequest.swift`).
    var ask: ComposerAsk?
    var askHost: NSHostingController<RequestPanel>?
    /// The request laid out last: another one, or another of its questions, moves the box.
    var askShown: (item: String, step: Int)?
    /// The conversation's catch-ups at the last refresh (`ConversationModel.catchUps`).
    private var seenCatchUp: (id: String, count: Int)?

    private(set) var host: HostModel?
    private(set) var conversation: Conversation?
    var recall = PromptRecall()
    var model: ConversationModel?
    var draftKey: String?
    var drafts: [String: String] = [:]
    /// The words kept in the field under a message flying from it, until it shows: sent, they are
    /// no draft, here or where the field goes meanwhile.
    var flying: String?
    /// The field's text as its conversation's draft.
    var draftText: String { field.text == flying ? "" : field.text }
    /// Files changing open or close the box over a moment.
    var attachments: [PendingAttachment] = [] { didSet { morphNext = true } }
    var draftAttachments: [String: [PendingAttachment]] = [:]
    /// Messages come back into the edit of an earlier one (taken off the queue, or not steered in):
    /// their conversation's draft once the edit ends without them.
    var takenBack: [(text: String, files: [PendingAttachment])] = []
    typealias KeptEdit = (target: MessageTarget, text: String, files: [PendingAttachment], takenBack: [(text: String, files: [PendingAttachment])])
    /// An edit sent that did not go: it opens again as it was written, not as the message was.
    var unsent: KeptEdit?
    /// An edit left for another conversation: it opens again as it was written, while it is still the edit.
    var editLeft: KeptEdit?
    /// Quotes changing open or close the box over a moment.
    var quotes: [QuoteDraft] = [] { didSet { morphNext = true } }
    var draftQuotes: [String: [QuoteDraft]] = [:]
    /// Failed sends put back into a conversation's draft, removed once the Host records them or
    /// their failed turn is retried.
    var returnedSends: [String: ReturnedSend] = [:]
    var lastRetriedSeq = 0
    var sending = false
    var lastHeight: CGFloat = 0
    /// What the shown suggestions, or the ones on their way, were asked for.
    var asked: String?
    /// The left button held on the text listens.
    var voice: ComposerVoice?

    init(app: AppModel, ui: WindowState) {
        self.app = app
        self.ui = ui
        super.init(frame: .zero)
        surface.contentView = box
        box.addSubview(field)
        box.addSubview(queue)
        box.addSubview(tray)
        box.addSubview(quoteTray)
        box.addSubview(editBanner)
        box.addSubview(send)
        box.addSubview(harness)
        box.addSubview(effortWord)
        box.addSubview(fast)
        box.addSubview(effortBar)
        box.addSubview(strip)
        for bar in [effortBar, strip] as [NSView] {
            bar.alphaValue = 0
            bar.isHidden = true
        }
        editBanner.isHidden = true
        editBanner.onCancel = { [weak self] in self?.app.editing = nil }
        addSubview(surface)
        tray.onRemove = { [weak self] index in self?.removeAttachment(at: index) }
        tray.onOpen = { [weak self] index in self?.openPasted(at: index) }
        tray.onResize = { [weak self] in
            guard let self else { return }
            self.morphNext = true
            self.needsLayout = true
            self.reportHeight()
        }
        quoteTray.onChange = { [weak self] quotes in
            guard let self else { return }
            self.quotes = quotes
            self.needsLayout = true
            self.reportHeight()
            self.updateSend()
        }
        quoteTray.onReturn = { [weak self] in self?.field.focus() }
        field.onPasteFiles = { [weak self] urls, image in self?.attach(urls: urls, image: image) ?? false }
        field.onDragFiles = { [weak self] over in
            guard let self else { return }
            self.surface.highlighted = over
        }
        field.onPasteText = { [weak self] text in self?.attach(pasted: text) ?? false }
        registerForDraggedTypes([.fileURL, .png, .tiff])
        // The model shows here, fainter than any placeholder.
        field.placeholderColor = Theme.t3.withAlphaComponent(0.38)
        topControls.location.makeMenu = { [weak self] in self?.locationMenu() ?? NSMenu() }
        harness.onOpen = { [weak self] _ in self?.openStrip() }
        effortWord.onOpen = { [weak self] in self?.openEffort() }
        fast.onToggle = { [weak self] in self?.toggleFast() }
        effortBar.onChoose = { [weak self] value in self?.choose(effort: value) }
        effortBar.onDone = { [weak self] in self?.closeBar() }
        strip.onAgent = { [weak self] agent in self?.choose(agent: agent, model: nil) }
        strip.onModel = { [weak self] agent, model in self?.choose(agent: agent, model: model) }
        strip.onMode = { [weak self] mode in self?.setPermission(mode) }
        strip.onAttach = { [weak self] in
            self?.closeBar()
            self?.chooseFiles()
        }
        strip.onDone = { [weak self] in self?.closeBar() }
        field.onChange = { [weak self] in self?.textChanged() }
        field.onSubmit = { [weak self] in self?.submit() }
        field.onQueue = { [weak self] in self?.submit(queue: true) }
        queue.onSteer = { [weak self] entry in self?.steer(entry) }
        queue.onTakeBack = { [weak self] entry in self?.takeBack(entry) }
        queue.onResume = { [weak self] in
            guard let self, let host = self.host, let id = self.conversation?.id else { return }
            host.resumeQueue(id)
        }
        field.onNextMode = { [weak self] in self?.nextPermission() }
        field.onKey = { [weak self] event in
            guard let self else { return false }
            return self.requestKey(event) || self.suggestionKey(event)
        }
        field.onCaretMove = { [weak self] in
            guard let self, !self.suggestions.isHidden else { return }
            self.updateSuggestions()
        }
        suggestions.onChoose = { [weak self] item in self?.take(item) }
        send.action = { [weak self] in self?.pressSend() }
        observing = Observing { [weak self] in self?.refresh() }
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
        voice = ComposerVoice(composer: self)
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func fontScaleChanged() {
        surface.refreshRadius()
        harness.refreshFont()
        for view in [send, fast, effortWord] as [NSView] { view.needsDisplay = true }
        queue.refreshFont()
        quoteTray.refreshFont(width: bounds.width - 16)
        needsLayout = true
        reportHeight()
    }

    /// Gone with a bar open, as when its window closes: the clicks it watched for go too.
    deinit {
        MainActor.assumeIsolated { if let outsideClicks { NSEvent.removeMonitor(outsideClicks) } }
    }

    override var isFlipped: Bool { true }

    func focus() { field.focus() }

    /// A passage of the transcript quoted as a card above the text, the caret in its note.
    func quote(_ passage: String) {
        let text = QuoteDraft.plain(passage)
        guard !text.isEmpty else { return }
        quotes.append(QuoteDraft(text: text))
        quoteTray.show(quotes, width: bounds.width - 16)
        needsLayout = true
        reportHeight()
        updateSend()
        // After the menu that asked for it has handled its key: Return choosing the item must not
        // reach the note.
        DispatchQueue.main.async { [weak self] in self?.quoteTray.focusLastNote() }
    }

    var isNew: Bool { app.current == nil }
    var running: Bool { conversation?.isRunning(in: model) ?? false }
    var agentId: String? { conversation?.agent ?? host.flatMap { app.draftAgent(on: $0)?.id } }
    var agent: AgentInfo? { agentId.flatMap { host?.agent($0) } }

    // MARK: Following the models

    private func refresh() {
        let current = app.current
        let previousHost = host?.id
        let previousEdit = editBanner.target
        host = current?.host ?? app.host(app.draft.host)
        conversation = current?.conversation
        model = current.map { $0.host.open($0.id) }
        let key = current?.id ?? "new"
        let switched = key != draftKey
        let catchUp = model.map { (id: $0.id, count: $0.catchUps) }
        let caughtUp = !switched && catchUp?.id == seenCatchUp?.id && catchUp?.count != seenCatchUp?.count
        seenCatchUp = catchUp
        if switched {
            recall.reset()
            if let draftKey {
                // Left while editing an earlier message: the field has the message, not the draft,
                // which is on disk as it was.
                if let target = editBanner.target {
                    editLeft = (target, field.text, attachments, takenBack)
                    takenBack = []
                    (drafts[draftKey], draftAttachments[draftKey]) = (nil, nil)
                } else {
                    (drafts[draftKey], draftAttachments[draftKey]) = (draftText, attachments)
                }
                draftQuotes[draftKey] = quotes
            }
            flying = nil
            draftKey = key
            // What this conversation had in the field, this session or, after a restart, on disk.
            let saved = DraftStore.shared.reopen(key, on: host)
            field.text = drafts[key] ?? saved?.text ?? ""
            attachments = draftAttachments[key] ?? tiles(saved)
            (drafts[key], draftAttachments[key]) = (nil, nil)
            tray.show(attachments)
            quotes = draftQuotes[key] ?? []
            quoteTray.show(quotes, width: bounds.width - 16)
            needsLayout = true
            hideSuggestions()
            DispatchQueue.main.async { [weak self] in self?.field.focus() }
        }
        followEditing(current?.id)
        reconcileReturnedSend()
        if let retried = app.retriedMessage, retried.seq != lastRetriedSeq {
            lastRetriedSeq = retried.seq
            clearRetried(retried.target)
        }
        if switched || host?.id != previousHost || editBanner.target != previousEdit { voice?.leftTarget() }
        // Chosen while a turn runs, they are for the next.
        harness.agent = agentId
        let modelText = settings.modelText(lastRun: agentId.flatMap { model?.lastModel(harness: $0) })
        harness.model = modelText
        followRequest()
        showPlaceholder()
        let wordWidth = effortWord.fittingWidth
        effortWord.word = DotMatrix.effortWord(shownEffort)
        if effortWord.fittingWidth != wordWidth { needsLayout = true }
        let fastNote = self.fastNote
        fast.note = fastNote ?? ""
        fast.isOn = fastOn
        if effortWord.isHidden != (efforts == nil) || fast.isHidden != (fastNote == nil) {
            effortWord.isHidden = efforts == nil
            fast.isHidden = fastNote == nil
            needsLayout = true
        }
        if effortOpen, efforts == nil { closeBar() }
        if bar === strip { strip.update(stripContent) }
        refreshTopControls()
        // Yours: one you did not type waits in the transcript, as the line saying where it came from.
        let waiting = Turn.waiting(model.map { Array($0.turns.values) } ?? [], held: conversation?.queueHeld == true)
            .filter { RelaySource.of(from: $0.from, turn: $0, senders: [:]) == nil }
            .map { QueueTray.Entry(id: $0.id, text: $0.inputText, attachments: $0.inputAttachments) }
        let held = model?.turns.values.contains(where: \.isQueued) == true && conversation?.queueHeld == true
        if waiting != queue.entries || held != queue.held {
            morphNext = true
            queue.show(waiting, held: held)
            needsLayout = true
        }
        updateSend()
        // Another conversation's text, files, waiting messages and request are in place at once,
        // and what its records brought on opening it: they were there before.
        if switched || caughtUp { morphNext = false }
        reportHeight()
    }

    /// Sets a view property only when it changes; a shown or hidden control moves the others.
    func set<View: NSView, Value: Equatable>(_ key: ReferenceWritableKeyPath<View, Value>, of view: View, _ value: Value) {
        guard view[keyPath: key] != value else { return }
        view[keyPath: key] = value
        if key == \View.isHidden { needsLayout = true }
    }

    func textChanged() {
        morphNext = true
        updateSend()
        updateSuggestions()
        needsLayout = true
        reportHeight()
        keepDraft()
    }

    /// The draft on disk follows the field, but not while an earlier message is being edited:
    /// that text is the message's.
    func keepDraft() {
        guard let draftKey, editBanner.target == nil else { return }
        DraftStore.shared.set(draftKey, text: draftText, attachments: attachments.compactMap(\.ref), pasted: attachments.compactMap(\.pasted), on: host)
    }

    func updateSend() {
        // Nothing reaches a machine that is away; what is typed waits as a draft.
        let reachable = host.map { !$0.isOffline } ?? false
        // A question chosen or written for: on to the next, or the answer. Words written for a
        // permission or plan: a reply with them.
        let questions = answersRequest ? asking?.questions : nil
        let goesOn = questions.map { $0.canGoOn(writing: field.text) } ?? (answersRequest && hasContent)
        let title = !goesOn ? nil : questions.map { $0.isLast ? String(localized: "回答") : String(localized: "下一个") } ?? String(localized: "回复")
        if title != send.title {
            send.title = title
            morphNext = true
            needsLayout = true
        }
        if let title {
            send.solid = reachable
            send.label = title
            set(\.toolTip, of: send, String(localized: "\(title)（Return）"))
            send.isEnabled = reachable
        } else if stops {
            send.symbol = StepSymbols.stop
            send.symbolSize = 10
            // While a card waits for you, its answer is the main thing to do, not stopping.
            send.solid = asking == nil && reachable
            send.label = String(localized: "停止")
            set(\.toolTip, of: send, String(localized: "停止（⌘.）"))
            send.isEnabled = reachable
        } else {
            send.symbol = "arrow.up"
            send.symbolSize = 13
            send.solid = hasContent
            send.label = String(localized: "发送")
            // ⌘↩ beside Return where it does something else: start in the background, or wait for the turn.
            let tip = attachments.contains(where: \.isUploading) ? String(localized: "文件还在上传")
                : attachments.contains(where: \.isFailed) ? String(localized: "有文件没传上去，先移除它")
                : isNew ? String(localized: "发送（Return）\n在后台开始（⌘↩）")
                : running ? String(localized: "发送（Return）\n这一轮结束后再发（⌘↩）")
                : String(localized: "发送（Return）")
            set(\.toolTip, of: send, tip)
            send.isEnabled = hasContent && reachable && !sending && !attachments.contains(where: \.holdsSending)
        }
    }

    /// While a turn runs with nothing written or added, the button stops it; a picture or a quote
    /// alone, still uploading too, is something to send.
    var stops: Bool { running && field.text.isEmpty && quotes.isEmpty && attachments.isEmpty }

    /// Text, quotes, or files that have uploaded.
    var hasContent: Bool {
        !field.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !quotes.isEmpty
            || attachments.contains { $0.ref != nil || $0.pasted != nil || $0.folder != nil }
    }

    /// The model, faint, until something is written; while the agent asks, what writing does. In
    /// two rows the model is named beside the harness's button, so the text's place stays empty:
    /// named there as well it read as something already typed.
    private func showPlaceholder() {
        let model = twoRows ? "" : harness.model
        let text = answersRequest ? asking?.placeholder ?? model : model
        if field.placeholder != text { field.placeholder = text }
    }

    // MARK: Layout

    /// The field's width in one row, from the harness to send: the effort and fast mode give way
    /// to what is written.
    private func oneRowFieldWidth(_ width: CGFloat) -> CGFloat {
        max(40, width - (8 + Theme.composerControl + 6) - (6 + Theme.composerControl + 8))
    }

    /// The text gets a row of its own when it does not fit beside the buttons, or anything shows above it.
    private func wantsTwoRows(_ width: CGFloat) -> Bool {
        asking != nil || queue.height > 0 || !editBanner.isHidden || !attachments.isEmpty || !quotes.isEmpty
            || !field.fitsOneLine(width: oneRowFieldWidth(width))
    }

    override func layout() {
        super.layout()
        let width = bounds.width
        // What was written moves the pieces; a new width (the window) or another conversation
        // puts them in place at once.
        let animated = morphNext && width == laidOutWidth
        // The page grows the composer upward: its top moved. The box stays where it is on screen
        // until it moves itself.
        if laidOutHeight > 0, bounds.height != laidOutHeight {
            surface.frame.origin.y += bounds.height - laidOutHeight
        }
        laidOutHeight = bounds.height
        laidOutWidth = width
        twoRows = wantsTwoRows(width)
        showPlaceholder()
        let fieldWidth = twoRows ? width - Self.textInset * 2 : oneRowFieldWidth(width)
        if field.frame.width != fieldWidth { field.setFrameSize(NSSize(width: fieldWidth, height: field.height)) }
        let height = boxHeight
        // A new height goes to the page, which gives the composer its frame and lays it out
        // again: that layout is part of the same move.
        if bounds.height == height { morphNext = false }
        reportHeight()
        // The box stands on the composer's bottom edge and grows upward.
        morph.place(surface, frame: CGRect(x: 0, y: bounds.height - height, width: width, height: height), animated: animated)
        let writing: CGFloat = bar == nil ? 1 : 0
        let control = Theme.composerControl
        let row = twoRows ? height - 8 - control : floor((height - control) / 2)
        // Send at the right end, fast mode and the effort before it; the harness at the left.
        let sendWidth = send.width(height: control)
        let sendFrame = CGRect(x: width - 8 - sendWidth, y: row, width: sendWidth, height: control)
        morph.place(send, frame: sendFrame, alpha: writing, animated: animated)
        var right = sendFrame.minX - 6
        let fastFrame = CGRect(x: right - FastToggle.width, y: row, width: FastToggle.width, height: control)
        if !fast.isHidden { right = fastFrame.minX - 2 }
        let effortFrame = CGRect(x: right - effortWord.fittingWidth, y: row, width: effortWord.fittingWidth, height: control)
        if !effortWord.isHidden { right = effortFrame.minX }
        let fieldFrame = twoRows
            ? CGRect(x: Self.textInset, y: extrasHeight + 12, width: fieldWidth, height: field.height)
            : CGRect(x: 8 + control + 6, y: floor((height - field.height) / 2), width: fieldWidth, height: field.height)
        // In one row, what is written may run the whole line: the effort and fast mode fade to a
        // trace once something is written, and leave once the text reaches them.
        var trailing = writing
        if !twoRows, !field.text.isEmpty {
            trailing *= fieldFrame.minX + field.oneLineWidth + 12 < right ? 0.28 : 0
        }
        morph.place(fast, frame: fastFrame, alpha: trailing, animated: animated)
        // Coming back, the word waits for the bar folding into it.
        morph.place(effortWord, frame: effortFrame, alpha: trailing, fadesLate: foldingBack === effortBar, animated: animated)
        // In two rows the model shows by the harness, the text being above.
        harness.showsModel = twoRows
        let harnessWidth = twoRows ? min(harness.fittingWidth, max(control, right - 8 - 8)) : control
        let harnessFrame = CGRect(x: 8, y: row, width: harnessWidth, height: control)
        morph.place(harness, frame: harnessFrame, alpha: writing, fadesLate: foldingBack === strip, animated: animated)
        // Above the text, the questions asked first, then the messages waiting, over the one being written.
        let lead = requestHeight(width: width)
        if let askHost {
            // The panel keeps its size, laid out anew at each step of the move its lines would wrap
            // and slide over the text. A new one, or a question of another height, stands where it
            // ends and the box's edge rises over it. Answered, it goes at once.
            askHost.view.isHidden = asking == nil
            let frame = CGRect(x: 0, y: 0, width: width, height: lead)
            if animated, askHost.view.frame.size != frame.size { askHost.view.setFrameOrigin(CGPoint(x: 0, y: surface.frame.height - height)) }
            morph.place(askHost.view, frame: frame, alpha: writing, keepsSize: true, animated: animated)
        }
        queue.isHidden = queue.height == 0 || bar != nil
        let bannerHeight = editBanner.isHidden ? 0 : EditBanner.height
        tray.isHidden = attachments.isEmpty || bar != nil
        morph.place(queue, frame: CGRect(x: 0, y: lead, width: width, height: queue.height), alpha: writing, animated: animated)
        morph.place(editBanner, frame: CGRect(x: 0, y: lead + queue.height, width: width, height: bannerHeight), alpha: writing, animated: animated)
        morph.place(tray, frame: CGRect(x: 8, y: lead + queue.height + bannerHeight + 8, width: width - 16, height: tray.height), alpha: writing, animated: animated)
        quoteTray.isHidden = quotes.isEmpty || bar != nil
        if quoteTray.frame.width != width - 16 { quoteTray.measure(width: width - 16) }
        let quotesTop = lead + queue.height + bannerHeight + (attachments.isEmpty ? 0 : tray.height + 8) + 8
        morph.place(quoteTray, frame: CGRect(x: 8, y: quotesTop, width: width - 16, height: quoteTray.height), alpha: writing, animated: animated)
        morph.place(field, frame: fieldFrame, alpha: writing, keepsSize: true, animated: animated)
        queue.glyphCenter = 8 + control / 2
        queue.textLeft = fieldFrame.minX
        queue.buttonsRight = width - sendFrame.maxX
        // The bar opens out of the effort's word, and folds back into it.
        let whole = CGRect(x: 4, y: 4, width: width - 8, height: Self.rowHeight - 8)
        morph.place(effortBar, frame: effortOpen ? whole : effortFrame, alpha: effortOpen ? 1 : 0, fadesLate: !effortOpen, animated: animated)
        // The strip opens out of the harness button, which stays where it was.
        let stripOpen = bar === strip
        if stripOpen { strip.width = whole.width }
        morph.place(strip, frame: stripOpen ? whole : CGRect(x: 4, y: harnessFrame.minY - 4, width: harnessFrame.width + 8, height: Self.rowHeight - 8),
                    alpha: stripOpen ? 1 : 0, fadesLate: !stripOpen, animated: animated)
    }

}
