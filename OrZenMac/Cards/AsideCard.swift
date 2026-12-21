import AppKit
import OrZenKit

@MainActor
final class AsideController: NSViewController, CardContent {
    var onCardChange: (() -> Void)?
    private let app: AppModel
    private let host: HostModel
    let question: AsideQuestion
    var asideId: String? { question.asideId }
    /// Its first question on its way to the Host: the side question listed meanwhile is this one.
    var isAsking: Bool { question.sending }
    private let expand = BarButton(symbol: StepSymbols.openInMain, label: String(localized: "在主区域打开"), help: String(localized: "在主区域打开"), symbolSize: 12)
    private let transcript = TranscriptController()
    private let note = ScaledLabel(wrappingLabelWithString: "")
    private let composer: CardComposer
    private var observing: Observing?
    private var name = ""

    init(_ question: AsideQuestion) {
        app = question.app
        host = question.host
        self.question = question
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
        transcript.onQuote = { [weak self] in self?.ask(quote: $0) }
        transcript.scrollView.isHidden = true
        note.scaledFont = { Theme.meta() }
        note.textColor = Theme.t3
        note.alignment = .center
        composer.placeholder = String(localized: "在旁边问一句")
        composer.onSend = { [weak self] text, done in self?.ask(text, done: done) }
        composer.text = question.draft
        composer.quotes = question.quotes
        composer.onChange = { [weak self] in
            guard let self else { return }
            if asideId == nil {
                question.draft = composer.text
                question.quotes = composer.quotes
            }
            view.needsLayout = true
        }
        for view in [transcript.scrollView, note, composer] as [NSView] { root.addSubview(view) }
        view = root
    }

    override func viewWillAppear() {
        super.viewWillAppear()
        observing = Observing { [weak self] in self?.refresh() }
        if let asideId {
            host.prefetch(asideId)
            host.showBeside(asideId)
        }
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
        question.opened()
        if let asideId { host.showBeside(asideId) }
    }

    func ask(quote: String) {
        _ = view
        composer.quote(quote)
        focus()
    }

    func focus() {
        _ = view
        composer.focus()
    }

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
        view.needsLayout = true
    }

    private func show(_ model: ConversationModel?, note text: String?) {
        note.stringValue = text ?? ""
        note.isHidden = text == nil
        transcript.scrollView.isHidden = model == nil
        guard let model else { return }
        transcript.bind(model: model, host: host, app: app, agentsKey: host.agents.map(\.id).joined(separator: ","))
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

    private func asked() {
        if view.window != nil { host.showBeside(asideId) }
        onCardChange?()
    }

    private func openInMain() {
        guard let asideId else { return }
        composer.handOverEdit()
        app.selection = .conversation(host: host.id, id: asideId)
    }

    private func place() {
        let bounds = view.bounds
        let width = max(0, bounds.width - 24)
        let boxHeight = composer.height(width: width)
        composer.frame = CGRect(x: 12, y: bounds.height - 12 - boxHeight, width: width, height: boxHeight)
        let shown = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, composer.frame.minY - 8))
        transcript.scrollView.frame = shown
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
