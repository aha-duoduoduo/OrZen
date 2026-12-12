import Foundation
import OrZenKit

/// The order both decks keep their cards in, the Mac's (`CardDecks`) and the phone's
/// (`SubagentDeck`): the list of side questions and subagents, a card for each of them in the
/// list's order as the deck is made, then the others (a side question not asked yet, pages); turned
/// round, the deck keeps that order going round. The listed ones' cards come and go with them, a
/// new one put after the card of the one listed before it, so the cards already there stay put.
/// Laid out, the list's card comes first, then a side question not asked yet, the listed ones in
/// the list's order, and the others newest first (`tiles`). Each side keeps its own gestures and
/// layout.
@MainActor
enum DeckOrder {
    /// What a card is to the order.
    enum Place: Equatable {
        case list
        /// A side question or subagent in the list, by its entry's key (`AgentEntry.key`).
        case entry(String)
        /// A side question not asked yet.
        case newAside
        /// A page, a file.
        case other
    }

    /// The cards following `entries`: those of entries gone taken out, those of new ones made by
    /// `make` and put in their places; a side question just asked takes the card it was asked on,
    /// which `adopt` gives (its card is told only once the Host answers, and the side question may
    /// be listed before). Each listed one's card with its entry as it is now, for the deck to show
    /// once it has its cards (showing one can ask about them).
    static func follow<Card: AnyObject>(_ cards: [Card], entries: [AgentEntry], place: (Card) -> Place,
                                        adopt: (AgentEntry) -> Card?, make: (AgentEntry) -> Card)
        -> (cards: [Card], gone: [Card], added: Bool, listed: [(entry: AgentEntry, card: Card)]) {
        let keys = Set(entries.map(\.key))
        let gone = cards.filter { if case .entry(let key) = place($0) { !keys.contains(key) } else { false } }
        var cards = cards.filter { card in !gone.contains { $0 === card } }
        var added = false
        var listed: [(entry: AgentEntry, card: Card)] = []
        for entry in entries {
            if let card = cards.first(where: { place($0) == .entry(entry.key) }) ?? (entry.isAside ? adopt(entry) : nil) {
                listed.append((entry, card))
                continue
            }
            let card = make(entry)
            // After the card of the one listed before it; the first after the list's card.
            let before = listed.last.flatMap { last in cards.firstIndex { $0 === last.card } }
                ?? cards.firstIndex { place($0) == .list }
            cards.insert(card, at: before.map { $0 + 1 } ?? (cards.firstIndex { place($0) != .list } ?? cards.count))
            listed.append((entry, card))
            added = true
        }
        return (cards, gone, added, listed)
    }

    /// The cards laid out: the list's first, then a side question not asked yet, the listed ones
    /// in the list's order, and pages and files newest first by `since`.
    static func tiles<Card: AnyObject>(_ cards: [Card], entries: [AgentEntry], place: (Card) -> Place, since: (Card) -> Date) -> [Card] {
        let order = Dictionary(entries.enumerated().map { ($0.element.key, $0.offset) }, uniquingKeysWith: { first, _ in first })
        func rank(_ card: Card) -> (group: Int, at: Int) {
            switch place(card) {
            case .list: (0, 0)
            case .newAside: (1, 0)
            case .entry(let key): (2, order[key] ?? .max)
            case .other: (3, 0)
            }
        }
        return cards.enumerated().map { (index: $0.offset, card: $0.element, rank: rank($0.element)) }
            .sorted { a, b in
                if a.rank != b.rank { return a.rank < b.rank }
                let (x, y) = (since(a.card), since(b.card))
                return x != y ? x > y : a.index < b.index
            }
            .map(\.card)
    }
}
