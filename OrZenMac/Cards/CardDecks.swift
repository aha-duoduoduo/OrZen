import AppKit
import OrZenKit

/// Which cards each conversation has, for the stack to show (`CardStackController`): a deck for
/// each conversation shown while the app runs, made the first time with the list of its side
/// questions and subagents, shown with the side question opened last in front, or the list. Left as a
/// new one would be made, a deck goes, to be made again if the conversation comes back; of the rest
/// only the eight shown last keep their cards, the words of a question not sent kept beside them
/// (`AsideMemory`). The open conversation's side questions and subagents are followed while
/// the cards show, each with a card of its own, in the order the decks keep (`DeckOrder`).
@MainActor
final class CardDecks {
    /// Decks with cards of their own kept for conversations not shown; older ones let them go.
    private static let kept = 8
    private var decks: [String: CardDeck] = [:]
    private var key: String?
    /// The open conversation's subagents, followed while the cards show.
    private(set) var subagents: SubagentList?
    /// A new card of a kind, for the conversation; with a question written before and not sent, its.
    private let make: (CardKind, AsideQuestion?, HostModel, String) -> Card
    /// The subagents changed: the cards of those gone, out of the deck, and whether any came.
    var onSubagents: ((_ gone: [Card], _ added: Bool) -> Void)?

    init(make: @escaping (CardKind, AsideQuestion?, HostModel, String) -> Card) {
        self.make = make
    }

    /// The open conversation's deck.
    var deck: CardDeck? { key.flatMap { decks[$0] } }

    static func key(_ conversation: (host: HostModel, id: String)?) -> String? {
        conversation.map { "\($0.host.id)|\($0.id)" }
    }

    func isShowing(_ conversation: (host: HostModel, id: String)?) -> Bool { Self.key(conversation) == key }

    /// The deck of the conversation shown now, made the first time.
    func show(_ conversation: (host: HostModel, id: String)?) {
        let next = Self.key(conversation)
        guard next != key else { return }
        if let leaving = deck, let key, leaving.cards.allSatisfy({ $0.kind == .agents }) { decks[key] = nil }
        key = next
        if let conversation, let next, decks[next] == nil {
            decks[next] = CardDeck([make(.agents, nil, conversation.host, conversation.id)], host: conversation.host, conversationId: conversation.id)
        }
        deck?.used = Date()
        let full = decks.filter { $0.key != key && $0.value.cards.count > 1 }.sorted { $0.value.used > $1.value.used }
        for (oldKey, old) in full.dropFirst(Self.kept) {
            for card in old.cards { card.content.cardClosed() }
            decks[oldKey] = nil
        }
    }

    /// The deck as it comes up: the side question opened last in front, or the list's card.
    func turnToFront(_ asides: AsideMemory) {
        guard let deck else { return }
        func question(_ card: Card) -> AsideQuestion? { (card.content as? AsideController)?.question }
        // The questions written on a deck let go since, each on its card again.
        for unsent in asides.unsent(host: deck.host, conversationId: deck.conversationId)
        where !deck.cards.contains(where: { question($0) === unsent }) {
            deck.cards.insert(make(.aside(nil), unsent, deck.host, deck.conversationId), at: 1)
        }
        let front = asides.front(of: deck.cards, host: deck.host, conversationId: deck.conversationId, question: question)
        if let index = front ?? deck.index(of: .agents) { deck.turn(to: index) }
    }

    // MARK: The listed ones' cards

    /// The open conversation's side questions and subagents, followed while the cards show.
    func followSubagents(of conversation: (host: HostModel, id: String)?, shown: Bool) {
        if subagents?.conversationId != conversation?.id || subagents?.host !== conversation?.host {
            subagents?.stop()
            subagents = conversation.map { SubagentList(host: $0.host, conversationId: $0.id) }
            subagents?.onChange = { [weak self] in self?.syncSubagents() }
        }
        if shown { subagents?.start() } else { subagents?.stop() }
        syncSubagents()
    }

    /// Every listed one has a card, after the list's; one gone takes its card with it.
    private func syncSubagents() {
        guard let deck, let subagents, subagents.loaded else {
            onSubagents?([], false)
            return
        }
        let make = make
        let changed = DeckOrder.follow(deck.cards, entries: subagents.entries, place: \.place, adopt: { entry in
            // The side question asked on a new card is that card's.
            let card = deck.cards.first { card in
                guard card.kind == .aside(nil), let aside = card.content as? AsideController else { return false }
                return aside.isAsking || aside.asideId == entry.id
            }
            card?.kind = .aside(entry.id)
            return card
        }, make: { make(CardKind.of($0), nil, deck.host, deck.conversationId) })
        deck.cards = changed.cards
        for (entry, card) in changed.listed { (card.content as? SubagentController)?.show(entry) }
        onSubagents?(changed.gone, changed.added)
    }
}
