import Foundation
import OrZenKit

/// The order both decks keep their cards in, the Mac's (`CardDecks`) and the phone's
/// (`SubagentDeck`): the subagents' list, a card for each subagent in the order they started, then
/// the others (side questions, pages); turned round, the deck keeps that order going round. The
/// subagents' cards come and go with the subagents, a new one behind the last of the subagents'
/// cards that follow the list's. Laid out, the list's card comes first and the others follow
/// newest first (`tiles`). Each side keeps its own gestures and layout.
@MainActor
enum DeckOrder {
    /// What a card is to the order.
    enum Place: Equatable {
        case list
        /// A subagent's, by its entry's key (`AgentEntry.key`).
        case subagent(String)
        /// A side question, a page.
        case other
    }

    /// The cards with the subagents' following `entries`: those of subagents gone taken out, those
    /// of new ones made by `make` and put in their places; each subagent's card with its entry as
    /// it is now, for the deck to show once it has its cards (showing one can ask about them).
    static func follow<Card: AnyObject>(_ cards: [Card], entries: [AgentEntry], place: (Card) -> Place, make: (AgentEntry) -> Card)
        -> (cards: [Card], gone: [Card], added: Bool, subagents: [(entry: AgentEntry, card: Card)]) {
        let keys = Set(entries.map(\.key))
        let gone = cards.filter { if case .subagent(let key) = place($0) { !keys.contains(key) } else { false } }
        var cards = cards.filter { card in !gone.contains { $0 === card } }
        var added = false
        var subagents: [(entry: AgentEntry, card: Card)] = []
        for entry in entries {
            if let card = cards.first(where: { place($0) == .subagent(entry.key) }) {
                subagents.append((entry, card))
                continue
            }
            let card = make(entry)
            subagents.append((entry, card))
            cards.insert(card, at: slot(in: cards.map(place)))
            added = true
        }
        return (cards, gone, added, subagents)
    }

    /// Where a new subagent's card goes: going round from the list's card, after the subagents'
    /// cards that follow it; with no list, before the first of the others.
    static func slot(in places: [Place]) -> Int {
        guard let start = places.firstIndex(of: .list) else { return places.firstIndex(of: .other) ?? places.count }
        var index = start
        for step in 1..<max(1, places.count) {
            let at = (start + step) % places.count
            guard case .subagent = places[at] else { break }
            index = at
        }
        return index + 1
    }

    /// The cards laid out: the list's first, then the others newest first by `since`, when each
    /// started or was asked; those of the same time keep the deck's order.
    static func tiles<Card: AnyObject>(_ cards: [Card], place: (Card) -> Place, since: (Card) -> Date) -> [Card] {
        let list = cards.filter { place($0) == .list }
        let rest = cards.filter { place($0) != .list }.enumerated()
            .map { (index: $0.offset, card: $0.element, since: since($0.element)) }
            .sorted { $0.since != $1.since ? $0.since > $1.since : $0.index < $1.index }
        return list + rest.map(\.card)
    }

    /// The side question last asked about the conversation: a deck made for it shows it.
    static func latestAside(of conversationId: String, on host: HostModel) -> Conversation? {
        host.conversations.values.filter { $0.parentId == conversationId && $0.isAside && $0.deletedAt == nil }
            .max { $0.createdAt < $1.createdAt }
    }
}
