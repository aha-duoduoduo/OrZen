import AppKit

/// What a card shows, as the deck tells one card from another.
enum CardKind: Equatable {
    /// The open conversation's side questions and subagents: every deck has this one.
    case agents
    /// A side question; nil until its first question is asked.
    case aside(String?)
    case preview(PreviewResource.Content)
    /// A subagent's conversation, read beside the one it works for.
    case subagent(String)
    /// An agent's own subagent, a step of the conversation, read on its own the same way.
    case step(String)
}

extension CardKind {
    /// A listed one's card, by where it is kept.
    static func of(_ entry: AgentEntry) -> CardKind {
        switch entry.source {
        case .conversation(let id): .subagent(id)
        case .step(let id): .step(id)
        case .aside(let id): .aside(id)
        }
    }
}

/// What a card's content gives the card it lies on: a mark and a name for its title row, the
/// buttons that act on it there, and word when any of them changes.
@MainActor
protocol CardContent: NSViewController {
    var cardSymbol: String { get }
    /// In the symbol's place: a subagent's face, moving while it works.
    var cardFace: (face: PixelFace, mood: PixelFace.Mood, seed: Double)? { get }
    var cardTitle: String { get }
    /// Quieter, after the title: how many subagents there are, a subagent's effort.
    var cardDetail: String { get }
    /// Before the detail: the harness a subagent runs on.
    var cardDetailMark: NSImage? { get }
    /// In the title row, before the card's own buttons.
    var cardActions: [BarButton] { get }
    var onCardChange: (() -> Void)? { get set }
    /// The card is gone for good: what it holds can go (a copied file, a page loading).
    func cardClosed()
    /// At the front: the conversation it shows, if any, is the one kept up to date beside the open
    /// one. Every content says so, as a card that misses it would show only what it had.
    func cardCameForward()
}

extension CardContent {
    var cardFace: (face: PixelFace, mood: PixelFace.Mood, seed: Double)? { nil }
    var cardDetail: String { "" }
    var cardDetailMark: NSImage? { nil }
    var cardActions: [BarButton] { [] }
    func cardClosed() {}
}

/// One card of a deck: what it shows, and its view once it has been on screen.
@MainActor
final class Card {
    var kind: CardKind
    let content: CardContent
    var view: CardView?
    /// When it was made: a page's card laid out among the others by it.
    let made = Date()

    init(_ kind: CardKind, content: CardContent) {
        self.kind = kind
        self.content = content
    }

    /// The listed ones' cards come and go with them, not by hand: a side question once asked.
    var closable: Bool {
        switch kind {
        case .agents, .subagent, .step: false
        case .aside(let id): id == nil
        case .preview: true
        }
    }

    /// Its place in the order the deck keeps (`DeckOrder`).
    var place: DeckOrder.Place {
        switch kind {
        case .agents: .list
        case .subagent(let id): .entry(AgentEntry.Source.conversation(id).key)
        case .step(let id): .entry(AgentEntry.Source.step(id).key)
        case .aside(let id): id.map { .entry(AgentEntry.Source.aside($0).key) } ?? .newAside
        case .preview: .other
        }
    }
}

/// The cards of one conversation, the front one first. Each conversation keeps its own while the
/// app runs.
@MainActor
final class CardDeck {
    var cards: [Card]
    /// The conversation it is for.
    let host: HostModel
    let conversationId: String
    /// When it was last shown, so the decks not shown for longest let their cards go first.
    var used = Date()

    init(_ cards: [Card], host: HostModel, conversationId: String) {
        self.cards = cards
        self.host = host
        self.conversationId = conversationId
    }

    func index(of kind: CardKind) -> Int? { cards.firstIndex { $0.kind == kind } }

    /// The deck turned so the card at `index` is in front, those before it going round to the back
    /// in their order: the cards keep the order they lie in.
    func turn(to index: Int) {
        guard cards.indices.contains(index), index > 0 else { return }
        cards = Array(cards[index...] + cards[..<index])
    }
}
