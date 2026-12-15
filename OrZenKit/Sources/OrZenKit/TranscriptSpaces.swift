import Foundation

/// A conversation held in part (`HeldLayout`): where its blanks go among the rows, and what rows a
/// turn held in part has. The rows of what is held are those the whole conversation would have;
/// only runs folded into one line are told from what is held, so what reaches into a blank is
/// fetched too (`HeldRecords.reach`).
final class SpaceFeed {
    private let outer: [SectionSpace]
    private var inner: [String: [SectionSpace]]
    private var next = 0
    let layout: HeldLayout
    /// Turns held in part whose work is in sight.
    var open: Set<String> = []

    init(_ layout: HeldLayout) {
        self.layout = layout
        outer = layout.spaces.filter { $0.inside == nil }
        inner = Dictionary(grouping: layout.spaces.filter { $0.inside != nil }) { $0.inside! }
    }

    var isEmpty: Bool { layout.spaces.isEmpty }

    /// Where an item belongs: what was noted of a turn after the next had begun is in its last section.
    func position(_ item: Item) -> Int {
        guard let turn = item.turnId, let end = layout.ends[turn] else { return item.position }
        return min(item.position, end - 1)
    }

    func isOmitted(_ item: Item) -> Bool {
        guard let turn = item.turnId ?? item.of, let parts = layout.omitted[turn] else { return false }
        let position = position(item)
        return parts.contains { $0.start <= position && position < $0.end }
    }

    /// Where a group's first item held stands.
    func first(of group: [Item]) -> Int? { group.lazy.filter { !self.isOmitted($0) }.map(position).min() }

    func hasSpace(before position: Int) -> Bool { next < outer.count && outer[next].start < position }

    /// The blanks before this position that are between turns, once each.
    func take(before position: Int) -> [SectionSpace] {
        var taken: [SectionSpace] = []
        while hasSpace(before: position) { taken.append(outer[next]); next += 1 }
        return taken
    }

    /// Those within a turn.
    func take(inside turn: String, before position: Int = .max) -> [SectionSpace] {
        guard let spaces = inner[turn] else { return [] }
        let taken = spaces.prefix { $0.start < position }
        inner[turn] = Array(spaces.dropFirst(taken.count))
        return Array(taken)
    }

    func hasSpace(inside turn: String, before position: Int) -> Bool { inner[turn]?.first.map { $0.start < position } ?? false }
}

extension TranscriptBuilder {
    /// The blanks before a group of rows; what ran in them is what the next header follows.
    func appendSpaces(before position: Int, previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        for space in feed.take(before: position) {
            appendSpace(space, into: &rows)
            let ran = foldsExchanges ? space.own : space.runner
            if let agent = ran.agent { previousAgent = (agent, ran.model.map { modelName($0, agent) ?? $0 } ?? previousAgent?.model) }
        }
    }

    /// A row for each section, so one fetched takes the place of its own; none for one that shows
    /// nothing, the middle of a turn whose work is folded.
    func appendSpace(_ space: SectionSpace, into rows: inout [TranscriptRow]) {
        for section in space.sections {
            let open = section.turns.filter { feed.layout.omitted[$0] == nil ? toggled.contains($0) : feed.open.contains($0) }
            guard section.within == nil || !open.isEmpty else { continue }
            push(&rows, TranscriptRow(id: Self.spaceId(section.start), gap: .none, content: .space(Blank(start: section.start, open: open)), turnId: nil))
        }
    }

    /// Whether a turn held in part has its work in sight.
    func isOpen(_ group: [Item], turn: Turn?) -> Bool {
        let parts = TurnParts(group, turn: turn, builder: self)
        if let exchange = exchangeSource(parts), !exchange.opened, typed(in: group, turn: turn) == nil { return false }
        return parts.running != (group.first?.turnId).map(toggled.contains)
    }

    public static func spaceId(_ start: Int) -> String { "space:\(start)" }
}

/// What the parts not held of a turn hold, for the rows that tell of the whole turn.
struct OmittedWork {
    var parts: [OmittedPart]

    /// Of a turn held in part, the rows at its beginning, or its end, are in a blank.
    var hidesStart: Bool { parts.first?.first == true }
    var hidesEnd: Bool { parts.last?.last == true }
    var steps: Int { parts.reduce(0) { $0 + $1.part.steps } }
    /// Where the work begins, as far as these tell.
    var started: Int { parts.map { $0.part.started ?? ($0.first ? .max : $0.start) }.min() ?? .max }
    /// Where the turn's answer stands when it is in the last part, not held.
    var answered: Int? { hidesEnd ? parts.last!.part.final ?? parts.last!.part.note : nil }
}
