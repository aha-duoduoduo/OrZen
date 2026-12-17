import AppKit

enum CardKind: Equatable {
    case agents
    case aside(String?)
    case preview(PreviewResource.Content)
    case subagent(String)
    case step(String)
}

extension CardKind {
    static func of(_ entry: AgentEntry) -> CardKind {
        switch entry.source {
        case .conversation(let id): .subagent(id)
        case .step(let id): .step(id)
        case .aside(let id): .aside(id)
        }
    }
}

@MainActor
protocol CardContent: NSViewController {
    var cardSymbol: String { get }
    var cardFace: (face: PixelFace, mood: PixelFace.Mood, seed: Double)? { get }
    var cardTitle: String { get }
    /// Quieter, after the title: how many subagents there are, a subagent's effort.
    var cardDetail: String { get }
    /// Before the detail: the harness a subagent runs on.
    var cardDetailMark: NSImage? { get }
    /// In the title row, before the card's own buttons.
    var cardActions: [BarButton] { get }
    var onCardChange: (() -> Void)? { get set }
    func cardClosed()
    func cardCameForward()
}

extension CardContent {
    var cardFace: (face: PixelFace, mood: PixelFace.Mood, seed: Double)? { nil }
    var cardDetail: String { "" }
    var cardDetailMark: NSImage? { nil }
    var cardActions: [BarButton] { [] }
    func cardClosed() {}
}

@MainActor
final class Card {
    var kind: CardKind
    let content: CardContent
    var view: CardView?
    let made = Date()

    init(_ kind: CardKind, content: CardContent) {
        self.kind = kind
        self.content = content
    }

    var closable: Bool {
        switch kind {
        case .agents, .subagent, .step: false
        case .aside(let id): id == nil
        case .preview: true
        }
    }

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

@MainActor
final class CardDeck {
    var cards: [Card]
    let host: HostModel
    let conversationId: String
    var used = Date()

    init(_ cards: [Card], host: HostModel, conversationId: String) {
        self.cards = cards
        self.host = host
        self.conversationId = conversationId
    }

    func index(of kind: CardKind) -> Int? { cards.firstIndex { $0.kind == kind } }

    func turn(to index: Int) {
        guard cards.indices.contains(index), index > 0 else { return }
        cards = Array(cards[index...] + cards[..<index])
    }
}
