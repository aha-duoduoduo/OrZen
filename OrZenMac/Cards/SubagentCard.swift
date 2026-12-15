import AppKit
import OrZenKit

/// A subagent on a card, read beside the conversation it works for, laid out as any conversation
/// is: its own conversation (one the Host runs, as Pi's delegated tasks), or an agent's own
/// subagent, a step of the conversation, read as one (`SubagentStep`). It stays on its card: the
/// main column keeps the conversation it works for. Its title row shows its face, the title its
/// agent gave it, the harness it runs on and its effort, as the subagents' list has them
/// (`show(_:)`). One the Host runs is a conversation of its own: a composer (`CardComposer`)
/// writes to it and, while it works and nothing is written, stops it, its requests asked there,
/// as on the phone. An agent's own subagent answers only the agent that started it, and is only
/// read.
@MainActor
final class SubagentController: NSViewController, CardContent {
    enum Source {
        case conversation(String)
        case step(conversation: String, item: String)
    }

    var onCardChange: (() -> Void)?
    private let app: AppModel
    private let host: HostModel
    private let source: Source
    private let transcript = TranscriptController()
    private var observing: Observing?
    /// An agent's own subagent, followed from its conversation while the card is open.
    private var step: SubagentStep?
    /// The subagent as its list has it, for the title row.
    private var entry: AgentEntry?
    private var composer: CardComposer?

    init(app: AppModel, host: HostModel, source: Source) {
        self.app = app
        self.host = host
        self.source = source
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    var cardSymbol: String { "person" }
    var cardFace: (face: PixelFace, mood: PixelFace.Mood, seed: Double)? { entry.map { ($0.face, $0.mood, $0.seed) } }
    var cardTitle: String { entry?.title ?? "" }
    var cardDetail: String { entry?.effort ?? "" }
    var cardDetailMark: NSImage? { entry.map { HarnessIcon.image(agent: $0.agent, size: CardView.detailMarkSize, color: Theme.t3) } }

    /// The subagent changed as its list follows it: its title row follows.
    func show(_ next: AgentEntry) {
        let before = entry
        entry = next
        guard before?.title != next.title || before?.face != next.face || before?.mood != next.mood || before?.agent != next.agent
                || before?.effort != next.effort else { return }
        onCardChange?()
    }

    override func loadView() {
        let root = SubagentRootView()
        root.onLayout = { [weak self] in self?.place() }
        root.addSubview(transcript.scrollView)
        if let besideId {
            let composer = CardComposer(app: app, host: host)
            composer.placeholder = String(localized: "给子代理发消息")
            composer.onSend = { [weak self] text, done in self?.send(text, to: besideId, done: done) }
            composer.onChange = { [weak root] in root?.needsLayout = true }
            root.addSubview(composer)
            self.composer = composer
        }
        view = root
    }

    /// The conversation the Host keeps up to date beside the open one: the subagent's own. An
    /// agent's own subagent is in the open conversation already.
    private var besideId: String? {
        if case .conversation(let id) = source { id } else { nil }
    }

    // Follows the subagent only while the card is at the front.
    override func viewWillAppear() {
        super.viewWillAppear()
        if let besideId {
            // Laid out as tiles, only one of them is followed: the rest show what they had.
            host.prefetch(besideId)
            host.showBeside(besideId)
        }
        observing = Observing { [weak self] in self?.refresh() }
        transcript.scrollView.isHidden = false
        transcript.cameIntoView()
    }

    override func viewDidDisappear() {
        super.viewDidDisappear()
        observing?.cancel()
        observing = nil
        transcript.keepPlace()
        if let besideId { host.stopShowingBeside(besideId) }
    }

    func cardClosed() {
        transcript.close()
        step?.close()
    }
    func cardCameForward() { if let besideId { host.showBeside(besideId) } }

    private func refresh() {
        let agentsKey = host.agents.map(\.id).joined(separator: ",")
        switch source {
        case .conversation(let id):
            transcript.bind(model: host.open(id), host: host, app: app, agentsKey: agentsKey)
            composer?.follow(host.conversations[id])
        case .step(let conversationId, let item):
            let step = step ?? SubagentStep(host: host, parent: host.open(conversationId), stepId: item)
            self.step = step
            transcript.bind(model: step.model, host: host, app: app, agentsKey: agentsKey)
        }
    }

    private func send(_ text: String, to id: String, done: @escaping @MainActor (Bool) -> Void) {
        let host = host
        composer?.sending = true
        Task { [weak self] in
            var taken = true
            do { try await host.send(text: text, to: id) } catch {
                taken = false
                self?.app.lastError = error.localizedDescription
            }
            self?.composer?.sending = false
            done(taken)
        }
    }

    private func place() {
        let bounds = view.bounds
        var shown = bounds
        if let composer {
            let width = max(0, bounds.width - 24)
            let height = composer.height(width: width)
            composer.frame = CGRect(x: 12, y: bounds.height - 12 - height, width: width, height: height)
            shown.size.height = max(0, composer.frame.minY - 8)
        }
        transcript.scrollView.frame = shown
        // The text fades out at the card's title row and its foot.
        transcript.setInsets(NSEdgeInsets(top: 8, left: 0, bottom: composer == nil ? 20 : 16, right: 0),
                             fades: TranscriptFades(top: 0...12, bottom: (shown.height - 16)...shown.height))
    }
}

private final class SubagentRootView: NSView {
    var onLayout: (() -> Void)?
    override var isFlipped: Bool { true }
    override func layout() {
        super.layout()
        onLayout?()
    }
}
