import AppKit
import OrZenKit

/// A side question about a conversation, on a card of its own, as Claude Code's /btw: asked
/// without adding to the conversation, its answer coming in as it is written. The first question
/// can take the conversation's context (a fork of it) or not; the agent only reads. Follow-ups go
/// to the same side question; another one is another card. Asked in the card's composer
/// (`CardComposer`), where what the agent asks is asked too.
@MainActor
final class AsideController: NSViewController, CardContent {
    var onCardChange: (() -> Void)?
    private let app: AppModel
    private let host: HostModel
    /// What is asked, as both cards ask it.
    private let question: AsideQuestion
    /// The side question, once its first question is asked.
    var asideId: String? { question.asideId }
    private let expand = BarButton(symbol: StepSymbols.openInMain, label: String(localized: "在主区域打开"), help: String(localized: "在主区域打开"), symbolSize: 12)
    /// What was asked and answered, laid out as the main transcript is.
    private let transcript = TranscriptController()
    private let note = ScaledLabel(wrappingLabelWithString: "")
    private let composer: CardComposer
    private let withContext = ContextToggle()
    private var observing: Observing?
    private var name = ""

    init(app: AppModel, host: HostModel, sourceId: String, asideId: String?) {
        self.app = app
        self.host = host
        question = AsideQuestion(app: app, host: host, sourceId: sourceId, asideId: asideId)
        composer = CardComposer(app: app, host: host)
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    static let symbol = StepSymbols.aside
    var cardSymbol: String { Self.symbol }
    var cardTitle: String { name.isEmpty ? String(localized: "旁问") : name }
    var cardActions: [BarButton] { asideId == nil ? [] : [expand] }

    override func loadView() {
        let root = AsideRootView()
        root.onLayout = { [weak self] in self?.place() }
        expand.action = { [weak self] in self?.openInMain() }
        transcript.ownTurnsOnly = true
        transcript.scrollView.isHidden = true
        note.scaledFont = { Theme.meta() }
        note.textColor = Theme.t3
        note.alignment = .center
        composer.placeholder = String(localized: "在旁边问一句")
        composer.onSend = { [weak self] text, done in self?.ask(text, done: done) }
        composer.onChange = { [weak self] in self?.view.needsLayout = true }
        withContext.action = { [weak self] in self?.toggleContext() }
        for view in [transcript.scrollView, note, composer, withContext] as [NSView] { root.addSubview(view) }
        view = root
    }

    // Follows its side question only while it shows.
    override func viewWillAppear() {
        super.viewWillAppear()
        observing = Observing { [weak self] in self?.refresh() }
        if let asideId { host.showBeside(asideId) }
        transcript.cameIntoView()
    }

    override func viewDidDisappear() {
        super.viewDidDisappear()
        observing?.cancel()
        observing = nil
        transcript.keepPlace()
        if let asideId { host.stopShowingBeside(asideId) }
    }

    func cardClosed() { transcript.close() }

    func cardCameForward() {
        if let asideId { host.showBeside(asideId) }
    }

    /// Words from the conversation, quoted at the start of the question.
    func ask(quote: String) {
        _ = view
        composer.text = AsideQuestion.quoting(quote, before: composer.text)
        focus()
    }

    func focus() {
        _ = view
        composer.focus()
    }

    // MARK: Following

    private func refresh() {
        if let unavailable = question.unavailable { return show(nil, note: unavailable) }
        let named = question.name
        if named != name {
            name = named
            onCardChange?()
        }
        let aside = question.aside
        show(aside.map { host.open($0.id) }, note: question.note)
        composer.follow(aside)
        composer.sending = question.sending
        withContext.isHidden = asideId != nil
        withContext.isEnabled = question.canTakeContext
        withContext.on = question.takesContext
        view.needsLayout = true
    }

    /// The side question's own questions and answers, as the main transcript lays them out: a
    /// fork's copied turns are the conversation it came from, and are left out.
    private func show(_ model: ConversationModel?, note text: String?) {
        note.stringValue = text ?? ""
        note.isHidden = text == nil
        transcript.scrollView.isHidden = model == nil
        guard let model else { return }
        transcript.bind(model: model, host: host, app: app, agentsKey: host.agents.map(\.id).joined(separator: ","))
    }

    // MARK: Actions

    private func toggleContext() {
        question.contextChosen.toggle()
        refresh()
    }

    private func ask(_ text: String, done: @escaping @MainActor (Bool) -> Void) {
        guard question.canAsk(text) else { return done(false) }
        let first = asideId == nil
        question.ask(text) { [weak self] taken in
            guard let self else { return }
            if taken, first { asked() }
            done(taken)
            refresh()
        }
        refresh()
    }

    /// The side question exists now: the card follows it, and offers to open it.
    private func asked() {
        if view.window != nil { host.showBeside(asideId) }
        onCardChange?()
    }

    /// The side question in the main column, as any conversation, for what the card does not
    /// show: its steps, a request to answer.
    private func openInMain() {
        guard let asideId else { return }
        app.selection = .conversation(host: host.id, id: asideId)
    }

    // MARK: Layout

    private func place() {
        let bounds = view.bounds
        // The question box at the foot, a line of what to take under it before one is asked.
        let controls: CGFloat = withContext.isHidden ? 0 : ContextToggle.height + 8
        let width = max(0, bounds.width - 24)
        let boxHeight = composer.height(width: width)
        composer.frame = CGRect(x: 12, y: bounds.height - 12 - controls - boxHeight, width: width, height: boxHeight)
        withContext.frame = CGRect(x: 12, y: composer.frame.maxY + 6, width: withContext.fittingWidth, height: ContextToggle.height)
        let shown = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, composer.frame.minY - 8))
        transcript.scrollView.frame = shown
        // The text fades out at the card's title row and over the question box.
        transcript.setInsets(NSEdgeInsets(top: 8, left: 0, bottom: 16, right: 0),
                             fades: TranscriptFades(top: 0...12, bottom: (shown.height - 16)...shown.height))
        let noteHeight = note.sizeThatFits(CGSize(width: bounds.width - 32, height: .greatestFiniteMagnitude)).height
        note.frame = CGRect(x: 16, y: shown.midY - noteHeight / 2, width: max(0, bounds.width - 32), height: noteHeight)
    }
}

private final class AsideRootView: NSView {
    var onLayout: (() -> Void)?
    override var isFlipped: Bool { true }
    override func layout() {
        super.layout()
        onLayout?()
    }
}

/// Whether a new side question takes the conversation's context: a check and the words, on a soft
/// fill when it does. A checkbox to VoiceOver.
private final class ContextToggle: PressView {
    static let height: CGFloat = 24
    var on = true { didSet { if on != oldValue { needsDisplay = true } } }
    var isEnabled = true { didSet { if isEnabled != oldValue { alphaValue = isEnabled ? 1 : 0.5 } } }
    private var words: NSAttributedString { LineText.string(String(localized: "带上下文"), font: Theme.meta(), color: Theme.t2) }

    override init(frame: NSRect) {
        super.init(frame: frame)
        toolTip = String(localized: "让 Agent 看到这个对话到上一轮为止的内容")
        setAccessibilityLabel(String(localized: "带上下文"))
    }
    required init?(coder: NSCoder) { fatalError() }

    var fittingWidth: CGFloat { ceil(6 + 12 + 5 + LineText.width(words) + 8) }

    override func draw(_ dirtyRect: NSRect) {
        if on || hovering {
            (on && hovering ? Theme.pick : Theme.sel).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: 6, yRadius: 6).fill()
        }
        if let check = Symbol.image(on ? "checkmark.circle.fill" : "circle", size: 11, color: on ? Theme.t1 : Theme.t3) {
            Symbol.draw(check, centeredIn: CGRect(x: 6, y: 0, width: 12, height: bounds.height))
        }
        LineText.draw(words, in: CGRect(x: 6 + 12 + 5, y: 0, width: max(0, bounds.width - 23), height: bounds.height))
    }

    override var canPress: Bool { isEnabled }
    override func accessibilityRole() -> NSAccessibility.Role? { .checkBox }
    override func accessibilityValue() -> Any? { on ? 1 : 0 }
    override func isAccessibilityEnabled() -> Bool { isEnabled }
}
