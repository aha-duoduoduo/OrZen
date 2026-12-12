import AppKit
import OrZenKit

/// The cards floating over the conversation at the window's right: the list of side questions and
/// subagents, a card for each of them, a side question not asked yet, pages and files. They lie in a stack, the ones behind showing
/// their edges toward the top right; all are the same size, which dragging the front card's left or
/// bottom edge changes. The deck keeps the order its cards lie in: a sideways swipe or ⌥⌘← ⌥⌘→
/// turns it by one, and a click on an edge or on one in the list turns it round to that card.
/// Laid out (`CardTiles.swift`) all show at once. Each conversation keeps its own stack while the
/// app runs; the stack is shown or put away as a whole from the top row's switch.
@MainActor
final class CardStackController: NSViewController {
    /// How many cards show behind the front one; any more lie under the last of them.
    static let behind = 3
    /// How far each card behind shows past the one in front of it.
    static let step = CGSize(width: 9, height: 9)
    /// One margin around the stack, as the user asked (2026-11-12; it was 8): from the window's
    /// right edge, at least from its foot, and from the top row's icons above it, as far as those
    /// icons lie from the window's top. They are about 11 points tall (measured), in the middle of
    /// the row, so the stack's top, the row's foot, is that margin under them.
    static let inset: CGFloat = (Theme.topBar - 11) / 2
    static let minimumSize = CGSize(width: 300, height: 240)
    static let sizeKey = "orzen.cards.size"

    /// Where the cards start across the window now, in its coordinates; nil while none show.
    private(set) var coveredFrom: CGFloat?
    /// The cards moved or went: told whether to follow them over a moment.
    var onCovered: ((_ animated: Bool) -> Void)?
    private(set) var isShown = false
    /// Every card laid out at once, smaller (`CardTiles.swift`).
    var tiled = false
    var tileScroll: CGFloat = 0
    var tileTurn = 0
    /// Shown or put away, laid out or stacked: the top row's switches follow.
    var onState: (() -> Void)?

    private let app: AppModel
    /// Each conversation's cards.
    private lazy var decks: CardDecks = {
        let decks = CardDecks { [unowned self] kind, question, host, id in self.card(kind, asking: question, host: host, conversationId: id) }
        decks.onSubagents = { [weak self] gone, added in self?.subagentsChanged(gone: gone, added: added) }
        return decks
    }()
    private lazy var agents: AgentsController = {
        let agents = AgentsController(app: app)
        agents.onOpen = { [weak self] entry in self?.open(CardKind.of(entry)) }
        agents.onCardChange = { [weak self, weak agents] in if let agents { self?.changed(agents) } }
        return agents
    }()
    private var observing: Observing?
    /// Each show or put-away: a put-away's late cleanup does not undo a show after it.
    private var turn = 0
    /// Width, and height, or 0 to reach the window's foot.
    var size: CGSize
    var resizing: (edges: ResizeEdges, start: CGPoint, size: CGSize)?
    var swipe: (offset: CGFloat, base: CGRect)?
    /// The gesture under way was taken as a swipe (true) or left to what is under it (false).
    var gesture: Bool?
    var swipeEnded = false
    private var swipeMonitor: Any?
    var hovered: Card?
    /// The cards lifted and cut out while they move.
    private(set) lazy var cutouts = CardCutouts(stack: self)

    init(app: AppModel) {
        self.app = app
        let saved = UserDefaults.standard.array(forKey: Self.sizeKey) as? [Double] ?? []
        size = saved.count == 2 ? CGSize(width: saved[0], height: saved[1]) : CGSize(width: 400, height: 0)
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        MainActor.assumeIsolated { if let swipeMonitor { NSEvent.removeMonitor(swipeMonitor) } }
    }

    override func loadView() {
        let root = CardStackView()
        root.controller = self
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        observing = Observing { [weak self] in self?.followConversation() }
        swipeMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            guard let self else { return event }
            return self.scrolled(event) ? nil : event
        }
    }

    // MARK: The open conversation's deck

    var deck: CardDeck? { decks.deck }

    /// The deck's cards laid out as the list orders them (`DeckOrder.tiles`), pages by when each
    /// was opened.
    var tileOrder: [Card] {
        guard let deck else { return [] }
        return DeckOrder.tiles(deck.cards, entries: decks.subagents?.entries ?? [], place: \.place) { $0.made }
    }

    private func followConversation() {
        let current = app.current.map { (host: $0.host, id: $0.id) }
        guard !decks.isShowing(current) else { return }
        // One conversation to another changes at once, as the conversation does.
        if tiled { stack() }
        for card in deck?.cards ?? [] { remove(card) }
        decks.show(current)
        decks.followSubagents(of: current, shown: isShown)
        if isShown { decks.turnToFront(app.asides) }
        onState?()
        guard isShown, deck != nil else { return report(animated: false) }
        arrange(animated: false)
    }

    private func card(_ kind: CardKind, asking question: AsideQuestion? = nil, host: HostModel, conversationId: String) -> Card {
        let content: CardContent
        switch kind {
        case .agents: content = agents
        case .aside(let id):
            content = AsideController(question ?? AsideQuestion(app: app, host: host, sourceId: conversationId, asideId: id))
        case .preview(let resource): content = PreviewController(app: app, resource: PreviewResource(content: resource, host: host, conversationId: conversationId))
        case .subagent(let id): content = SubagentController(app: app, host: host, source: .conversation(id))
        case .step(let id): content = SubagentController(app: app, host: host, source: .step(conversation: conversationId, item: id))
        }
        if kind != .agents { content.onCardChange = { [weak self, weak content] in if let content { self?.changed(content) } } }
        return Card(kind, content: content)
    }

    /// A card's title or buttons changed, or its side question was asked: its card in the open
    /// conversation's deck follows (the subagents' card is the same in every deck).
    private func changed(_ content: CardContent) {
        guard let card = deck?.cards.first(where: { $0.content === content }) else { return }
        if let aside = content as? AsideController, let id = aside.asideId { card.kind = .aside(id) }
        card.view?.show(content, closable: card.closable)
    }

    // MARK: The listed ones' cards

    /// The side questions or subagents changed: the list follows, the cards of those gone leave at once, and the
    /// deck takes its new order.
    private func subagentsChanged(gone: [Card], added: Bool) {
        agents.show(decks.subagents)
        for card in gone {
            if hovered === card { hovered = nil }
            remove(card)
            card.content.cardClosed()
        }
        if added || !gone.isEmpty { arrange(animated: true) }
    }

    // MARK: Showing and putting away

    /// Shown from the switch, the side question opened last is in front, or the list's card
    /// (`AsideMemory.front`).
    @objc func toggle() { setShown(!isShown) }

    /// `keepingFront`: shown for a card put in front already.
    private func setShown(_ shown: Bool, keepingFront: Bool = false) {
        guard shown != isShown else { return }
        // The first list update is synchronous. Build the deck before showing it, so that
        // present() fans it out once instead of rearranging it as the list arrives.
        if shown { decks.subagents?.start() } else { decks.subagents?.stop() }
        if shown, !keepingFront { decks.turnToFront(app.asides) }
        isShown = shown
        turn += 1
        if shown { present() } else { putAway() }
        onState?()
    }

    /// The front card comes out of the switch's corner as it grows into place; those behind fan
    /// out from under it one after another.
    private func present() {
        guard let deck, app.current != nil else { return }
        // The conversation is told once, below, to slide over: told here first, it would jump.
        arrange(animated: false, reporting: false)
        cutouts.lift(moving: true, fanning: true)
        let front = slot(0)
        // Put away a moment ago, any of them may still be fading out, or shrunk.
        for view in deck.cards.compactMap(\.view) {
            CardMotion.restore(view)
            CardMotion.set(view, alpha: 1)
        }
        for (index, card) in deck.cards.prefix(Self.behind + 1).enumerated() {
            guard let view = card.view else { continue }
            CardMotion.set(view, alpha: 0)
            if index == 0 {
                CardMotion.move(view, to: front, from: front.offsetBy(dx: 18, dy: -14))
                CardMotion.grow(view, from: 0.94)
                CardMotion.fade(view, to: 1, duration: 0.2)
            } else {
                let delay = 0.06 + 0.045 * Double(min(index, Self.behind))
                CardMotion.move(view, to: view.frame, from: front, delay: delay)
                CardMotion.fade(view, to: 1, duration: 0.18, delay: delay)
            }
        }
        report(animated: true)
    }

    /// The reverse: those behind fold in under the front card, which shrinks away toward the switch.
    private func putAway() {
        guard let deck else { return }
        if tiled { stack() }
        cutouts.lift(moving: true)
        let front = slot(0)
        let turn = self.turn
        for (index, card) in deck.cards.enumerated() {
            guard let view = card.view, view.superview != nil else { continue }
            if index == 0 {
                CardMotion.move(view, to: front.offsetBy(dx: 14, dy: -10))
                CardMotion.shrink(view, to: 0.95)
                CardMotion.fade(view, to: 0, duration: 0.2, delay: 0.04) { [weak self] in
                    guard let self, self.turn == turn else { return }
                    for card in deck.cards { self.remove(card) }
                }
            } else {
                CardMotion.move(view, to: front, settle: 0.3)
                CardMotion.fade(view, to: 0, duration: 0.14)
            }
        }
        coveredFrom = nil
        onCovered?(true)
    }

    // MARK: Opening cards

    func showAgents() { open(.agents) }

    /// A page or file, on a card of its own; the same one again comes to the front.
    func preview(_ resource: PreviewResource) { open(.preview(resource.content)) }

    /// Words from the conversation, asked about on the side: on the side question in front, or on
    /// a new one.
    func ask(quote: String) {
        if let front = deck?.cards.first, case .aside = front.kind, let aside = front.content as? AsideController, isShown {
            aside.ask(quote: quote)
            return
        }
        guard let card = add(.aside(nil)) else { return }
        (card.content as? AsideController)?.ask(quote: quote)
    }

    func newAside() {
        guard let card = add(.aside(nil)) else { return }
        (card.content as? AsideController)?.focus()
    }

    /// Turns the deck to the card of `kind`, a new one if the deck has none.
    private func open(_ kind: CardKind) {
        if let index = deck?.index(of: kind) {
            if isShown { bringForward(index) } else { deck?.turn(to: index); setShown(true, keepingFront: true) }
        } else {
            add(kind)
        }
    }

    /// A new card at the front: it comes out from behind the stack into place.
    @discardableResult
    private func add(_ kind: CardKind) -> Card? {
        guard let deck, let current = app.current else { return nil }
        let card = card(kind, host: current.host, conversationId: current.id)
        if tiled { stack() }
        deck.cards.insert(card, at: 0)
        guard isShown else {
            setShown(true, keepingFront: true)
            return card
        }
        // Put down on top of the stack, coming in from the switch's corner.
        let view = cardView(card)
        CardMotion.set(view, alpha: 0)
        view.frame = slot(0).offsetBy(dx: 22, dy: -16)
        self.view.addSubview(view)
        arrange(animated: true)
        CardMotion.grow(view, from: 0.97)
        CardMotion.fade(view, to: 1, duration: 0.2)
        return card
    }

    // MARK: Moving through the deck

    /// The front card goes to the back, swinging out to `side` (-1 left, 1 right, as a swipe
    /// threw it) and in behind the others; the next comes forward.
    func next(side: CGFloat = -1) {
        guard let deck, isShown, !tiled, deck.cards.count > 1 else { return }
        let card = deck.cards[0]
        move(0, to: deck.cards.count - 1)
        arrange(animated: true, sinking: card, side: side)
    }

    /// The card at the back comes to the front.
    func previous() {
        guard let deck, isShown, !tiled, deck.cards.count > 1 else { return }
        bringForward(deck.cards.count - 1)
    }

    /// The deck turns round to the card at `index`: it comes out of the stack up and to the right,
    /// then down over the others to the front, as the card in front goes round to the back and
    /// those between follow it there, keeping their order.
    func bringForward(_ index: Int) {
        guard index > 0, let deck, deck.cards.indices.contains(index) else { return }
        let card = deck.cards[index], front = deck.cards[0]
        deck.turn(to: index)
        arrange(animated: true, lifting: card, sinking: index == deck.cards.count - 1 ? nil : front)
    }

    func move(_ index: Int, to place: Int) {
        guard let deck, deck.cards.indices.contains(index) else { return }
        let card = deck.cards.remove(at: index)
        deck.cards.insert(card, at: min(place, deck.cards.count))
    }

    /// The front card falls away; the rest move up.
    func close(_ card: Card) {
        guard let deck, card.closable, let index = deck.cards.firstIndex(where: { $0 === card }) else { return }
        deck.cards.remove(at: index)
        if let view = card.view {
            // Over the card coming forward under it while it falls away.
            view.layer?.zPosition = Self.above
            view.lifted = true
            CardMotion.move(view, to: view.frame.offsetBy(dx: 0, dy: 14), settle: 0.3)
            CardMotion.shrink(view, to: 0.94, duration: 0.2)
            CardMotion.fade(view, to: 0, duration: 0.18) { [weak self] in
                self?.remove(card)
                card.content.cardClosed()
                // Words written on it and not sent go with it.
                (card.content as? AsideController)?.question.draft = ""
            }
        }
        if hovered === card { hovered = nil }
        arrange(animated: true)
    }

    // MARK: Placing

    /// Every card where its place in the deck puts it, the front one on top; moving there along
    /// springs, or at once. A card `lifting` to the front swings out of the stack and comes down
    /// over the others half-way, so the cards are seen to change places; one `sinking` to the back
    /// goes out toward `side` (-1 left, 1 right) and is put back under the others.
    func arrange(animated: Bool, lifting: Card? = nil, sinking: Card? = nil, side: CGFloat = -1, reporting: Bool = true) {
        guard let deck, isShown else { return }
        guard !tiled else { return tile(animated: animated) }
        let lift = lift(deck)
        for (index, card) in deck.cards.enumerated() {
            let view = cardView(card)
            if view.superview == nil {
                view.frame = slot(index)
                CardMotion.set(view, alpha: 1)
                self.view.addSubview(view)
            }
            if animated, card === sinking {
                tuckBehind(card, view, at: index, side: side)
                continue
            }
            var frame = slot(index)
            if let lift, index >= lift.from { frame = frame.offsetBy(dx: 0, dy: -lift.by) }
            view.setDepth(index, peek: lift.flatMap { $0.from == index ? Self.step.height + $0.by : nil }, animated: animated)
            let z = Self.z(index)
            if animated, card === lifting {
                // Still under the cards it passes until half-way, then over them.
                CardMotion.swing(view, to: frame, through: view.frame.offsetBy(dx: 44, dy: -34), duration: 0.5)
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5 * 0.42) { [weak view] in view?.layer?.zPosition = z }
            } else {
                view.layer?.zPosition = z
                if animated { CardMotion.move(view, to: frame) } else { view.frame = frame }
            }
            if index == 0 {
                attach(card, animated: animated, after: card === lifting ? 0.2 : 0.08)
                card.content.cardCameForward()
            } else {
                hideContent(card, animated: animated)
            }
        }
        cutouts.lift(moving: animated)
        (view as? CardStackView)?.placed()
        if reporting { report(animated: animated) }
    }

    /// The front card thrown away is put to the bottom of the deck, as a card is: it goes on the
    /// way the fingers threw it until it is clear of the stack, still showing what it shows, then
    /// slides back in under the others to its place at the back.
    private func tuckBehind(_ card: Card, _ view: CardView, at index: Int, side: CGFloat) {
        let front = slot(0)
        let clear = side < 0 ? front.minX - view.frame.width - 24 : front.maxX + CGFloat(Self.behind) * Self.step.width + 24
        view.layer?.zPosition = Self.above
        CardMotion.swing(view, to: slot(index), through: CGRect(origin: CGPoint(x: clear, y: view.frame.minY + 14), size: view.frame.size),
                         duration: Self.tuck, turn: Self.tuckTurn)
        // Clear of the stack, it goes under it: what it shows goes with it.
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.tuck * Self.tuckTurn) { [weak self, weak card] in
            guard let self, let card, let view = card.view, let index = self.deck?.cards.firstIndex(where: { $0 === card }), index > 0 else { return }
            view.layer?.zPosition = Self.z(index)
            view.setDepth(index, peek: nil, animated: true)
            self.hideContent(card, animated: true)
        }
    }

    /// A little quicker than it was (0.62), as the user asked (2026-11-12).
    private static let tuck: CFTimeInterval = 0.45
    /// The share of the tuck spent going out, before it turns back under the stack.
    private static let tuckTurn = 0.42

    /// How much of a card behind shows over the card in front of it while the pointer lifts it:
    /// its title row, mark and title, as the user asked (2026-11-30; it rose 5 points). Those
    /// behind it rise with it, their edges still showing over it, so the pointer goes on to them.
    static let peek: CGFloat = 30
    /// The cards stop this far under the top row's icons, whose foot is `inset` over the stack's top.
    private static let peekGap: CGFloat = 4

    /// The card under the pointer, which with those behind it rises by `by`: as far as `peek`
    /// asks, or as the room under the icons over the last card lets it.
    private func lift(_ deck: CardDeck) -> (from: Int, by: CGFloat)? {
        guard let hovered, let index = deck.cards.firstIndex(where: { $0 === hovered }), index > 0 else { return nil }
        let last = slot(min(Self.behind, deck.cards.count - 1))
        let room = last.minY - (Theme.topBar - Self.inset + Self.peekGap)
        return (index, max(0, min(Self.peek - Self.step.height, room)))
    }

    /// Front cards over those behind them, each at a height of its own.
    static func z(_ index: Int) -> CGFloat { CGFloat(1000 - index) }
    /// Over all of them: a card falling away or swinging out.
    private static let above: CGFloat = 1100

    /// Where the card `index` places from the front lies: those behind up and to the right of it.
    func slot(_ index: Int) -> CGRect {
        let bounds = view.bounds
        let behind = CGFloat(min(Self.behind, max(0, (deck?.cards.count ?? 1) - 1)))
        let top = Theme.topBar + behind * Self.step.height
        let right = bounds.width - Self.inset - behind * Self.step.width
        let room = bounds.height - Self.inset - top
        let width = min(max(Self.minimumSize.width, size.width), max(Self.minimumSize.width, bounds.width * 0.75))
        let height = size.height > 0 ? min(max(Self.minimumSize.height, size.height), room) : room
        let front = CGRect(x: right - width, y: top, width: width, height: max(Self.minimumSize.height, height))
        let depth = CGFloat(min(index, Self.behind))
        return front.offsetBy(dx: depth * Self.step.width, dy: -depth * Self.step.height)
    }

    func report(animated: Bool) {
        let next = isShown && deck != nil && app.current != nil ? view.convert(slot(0), to: nil).minX : nil
        guard next != coveredFrom else { return }
        coveredFrom = next
        onCovered?(animated)
    }

    /// The window changed size: the cards take their places at once. Any other layout pass leaves
    /// them be, on their way where they are going.
    func layoutCards() {
        deck?.cards.forEach { $0.view?.placeGround() }
        guard view.bounds.size != laidOut else { return }
        laidOut = view.bounds.size
        guard isShown, resizing == nil, swipe == nil else { return }
        arrange(animated: false)
    }

    private var laidOut = CGSize.zero

    /// The picture the window's ground draws while it has one, for the cards' grounds; every
    /// card that has a view takes it, the rest when they get one.
    var groundPicture: GroundPicture? {
        didSet { deck?.cards.forEach { $0.view?.showGround(groundPicture) } }
    }

    func cardView(_ card: Card) -> CardView {
        if let view = card.view {
            if view.superview == nil { view.showGround(groundPicture) }
            return view
        }
        let view = CardView()
        view.showGround(groundPicture)
        view.show(card.content, closable: card.closable)
        view.onPick = { [weak self, weak card] in
            guard let self, let card, let index = self.deck?.cards.firstIndex(where: { $0 === card }) else { return }
            if self.tiled { self.pick(index) } else { self.bringForward(index) }
        }
        view.onClose = { [weak self, weak card] in
            if let card { self?.close(card) }
        }
        view.onAdd = { [weak self] in self?.newAside() }
        card.view = view
        return view
    }

    /// What the front card shows comes in as it arrives.
    func attach(_ card: Card, animated: Bool, after delay: CFTimeInterval = 0.08) {
        guard let view = card.view else { return }
        let content = card.content
        view.show(content, closable: card.closable)
        guard content.view.superview !== view.stage else {
            // Back at the front while it was fading away.
            if content.view.alphaValue < 1 { CardMotion.fade(content.view, to: 1, duration: 0.18) }
            return
        }
        content.view.removeFromSuperview()
        content.view.frame = view.stage.bounds
        view.stage.addSubview(content.view)
        guard animated else { return CardMotion.set(content.view, alpha: 1) }
        CardMotion.set(content.view, alpha: 0)
        CardMotion.fade(content.view, to: 1, duration: 0.22, delay: delay)
    }

    /// A card going behind lets what it shows go, so it stops following its conversation or
    /// playing its page.
    func hideContent(_ card: Card, animated: Bool) {
        guard let view = card.view, card.content.isViewLoaded, card.content.view.superview === view.stage else { return }
        guard animated else { return card.content.view.removeFromSuperview() }
        CardMotion.fade(card.content.view, to: 0, duration: 0.12) { [weak self, weak card] in
            guard let self, let card, self.deck?.cards.first !== card, card.content.view.superview === card.view?.stage else { return }
            card.content.view.removeFromSuperview()
        }
    }

    /// A card off the screen: put away, closed, or of another conversation.
    func remove(_ card: Card) {
        if let view = card.view, card.content.isViewLoaded, card.content.view.superview === view.stage { card.content.view.removeFromSuperview() }
        card.view?.removeFromSuperview()
        card.view.map(CardMotion.restore)
    }
}
