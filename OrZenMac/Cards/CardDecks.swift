import AppKit
import OrZenKit

/// Which cards each conversation has, for the stack to show (`CardStackController`): a deck for
/// each conversation shown while the app runs, made the first time with the subagents' list and the
/// side question last asked about it, shown with the list's card in front. Left as a new one would be made, a deck goes, to be made
/// again if the conversation comes back; of the rest only the eight shown last keep their cards.
/// The open conversation's subagents are followed while the cards show, each with a card of its
/// own, in the order the decks keep (`DeckOrder`).
@MainActor
final class CardDecks {
    /// Decks with cards of their own kept for conversations not shown; older ones let them go.
    private static let kept = 8
    private var decks: [String: CardDeck] = [:]
    private var key: String?
    /// The open conversation's subagents, followed while the cards show.
    private(set) var subagents: SubagentList?
    /// A new card of a kind, for the conversation.
    private let make: (CardKind, HostModel, String) -> Card
    /// The subagents changed: the cards of those gone, out of the deck, and whether any came.
    var onSubagents: ((_ gone: [Card], _ added: Bool) -> Void)?

    init(make: @escaping (CardKind, HostModel, String) -> Card) {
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
        if let leaving = deck, let key, leaving.cards.allSatisfy({ $0.kind == .agents }),
           DeckOrder.latestAside(of: leaving.conversationId, on: leaving.host) == nil { decks[key] = nil }
        key = next
        if let conversation, let next, decks[next] == nil {
            var cards = [make(.agents, conversation.host, conversation.id)]
            if let aside = DeckOrder.latestAside(of: conversation.id, on: conversation.host) {
                cards.append(make(.aside(aside.id), conversation.host, conversation.id))
            }
            decks[next] = CardDeck(cards, host: conversation.host, conversationId: conversation.id)
        }
        deck?.used = Date()
        // Each time it shows, the list's card is in front.
        if let deck, let index = deck.index(of: .agents) { deck.turn(to: index) }
        let full = decks.filter { $0.key != key && $0.value.cards.count > 1 }.sorted { $0.value.used > $1.value.used }
        for (oldKey, old) in full.dropFirst(Self.kept) {
            for card in old.cards { card.content.cardClosed() }
            decks[oldKey] = nil
        }
    }

    // MARK: The subagents' cards

    /// The open conversation's subagents, followed while the cards show.
    func followSubagents(of conversation: (host: HostModel, id: String)?, shown: Bool) {
        if subagents?.conversationId != conversation?.id || subagents?.host !== conversation?.host {
            subagents?.stop()
            subagents = conversation.map { SubagentList(host: $0.host, conversationId: $0.id) }
            subagents?.onChange = { [weak self] in self?.syncSubagents() }
        }
        if shown { subagents?.start() } else { subagents?.stop() }
        syncSubagents()
    }

    /// Every subagent has a card, after the list's; one gone takes its card with it.
    private func syncSubagents() {
        guard let deck, let subagents, subagents.loaded else {
            onSubagents?([], false)
            return
        }
        let make = make
        let changed = DeckOrder.follow(deck.cards, entries: subagents.entries, place: \.place,
                                       make: { make(CardKind.of($0), deck.host, deck.conversationId) })
        deck.cards = changed.cards
        for (entry, card) in changed.subagents { (card.content as? SubagentController)?.show(entry) }
        onSubagents?(changed.gone, changed.added)
    }
}
