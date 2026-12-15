import Foundation
import OrZenKit

/// Where the words looked for occur in a conversation: by section, the rows they are in and how
/// often. Those of sections that are here are told again with each build; the others are read once
/// (`TranscriptRows.find`). In a conversation that is not cut, everything is in one section.
struct FoundWords {
    struct Row: Equatable { var id: String; var count: Int }
    /// One of them: the row it is in, and which one there.
    struct Place: Equatable { var section: Int; var row: String; var occurrence: Int }
    enum Step: Equatable { case at(Place), read(Int), none }

    static let whole = Int.min

    var query: String?
    /// Sections that may hold them and have not been read, in order.
    private(set) var unread: [Int] = []
    /// The one shown.
    var current: Place?
    private var rows: [Int: [Row]] = [:]
    private var totals: [Int: Int] = [:]
    /// How often they occur in each row here, while the row shows the same: searching every row
    /// again at each step of an answer arriving took most of 30 ms of the main thread in a 500-turn
    /// conversation (2026-12-04).
    private var counts: [String: (content: RowContent, count: Int)] = [:]

    var count: Int { totals.values.reduce(0, +) }
    /// Which one of them all is shown, in order.
    var index: Int {
        guard let current else { return max(0, count - 1) }
        let before = totals.reduce(0) { $1.key < current.section ? $0 + $1.value : $0 }
        var inside = 0
        for row in rows[current.section] ?? [] {
            if row.id == current.row { return before + inside + current.occurrence }
            inside += row.count
        }
        return before
    }

    static func occurrences(of query: String, in content: RowContent) -> Int {
        guard let text = TranscriptLayout.searchText(content) as NSString? else { return 0 }
        var search = NSRange(location: 0, length: text.length), count = 0
        while true {
            let found = text.range(of: query, options: [.caseInsensitive, .widthInsensitive], range: search)
            guard found.location != NSNotFound, found.length > 0 else { return count }
            count += 1
            search = NSRange(location: NSMaxRange(found), length: text.length - NSMaxRange(found))
        }
    }

    /// The rows as built now, with the section of each; `held`, the sections here, and `outline`
    /// where they all start.
    mutating func note(_ built: [TranscriptRow], sections: [Int?], held: Set<Int>, outline: [Int]) {
        guard let query else { return }
        var next: [String: (content: RowContent, count: Int)] = [:], found: [Int: [Row]] = [:]
        next.reserveCapacity(built.count)
        for (index, row) in built.enumerated() {
            if case .space = row.content { continue }
            let count = counts[row.id].flatMap { $0.content == row.content ? $0.count : nil } ?? Self.occurrences(of: query, in: row.content)
            next[row.id] = (row.content, count)
            if count > 0 { found[(sections.indices.contains(index) ? sections[index] : nil) ?? Self.whole, default: []].append(Row(id: row.id, count: count)) }
        }
        counts = next
        let starts = Set(outline)
        rows = rows.filter { starts.contains($0.key) && !held.contains($0.key) }
        rows.merge(found) { $1 }
        totals = rows.mapValues { $0.reduce(0) { $0 + $1.count } }
        unread.removeAll { held.contains($0) || !starts.contains($0) }
        // The one shown stays, or the first in its row once that one is gone.
        guard let shown = current else { return }
        for (section, inside) in found {
            guard let row = inside.first(where: { $0.id == shown.row }) else { continue }
            current = Place(section: section, row: shown.row, occurrence: shown.occurrence < row.count ? shown.occurrence : 0)
            return
        }
        if rows[shown.section]?.contains(where: { $0.id == shown.row }) != true { current = last }
    }

    /// Sections the words may be in, beside those told of already.
    mutating func wait(for sections: [Int]) { unread = sections.filter { rows[$0] == nil }.sorted() }

    /// A section read, with the rows they are in.
    mutating func read(_ section: Int, _ found: [Row]) {
        unread.removeAll { $0 == section }
        rows[section] = found.isEmpty ? nil : found
        totals[section] = found.isEmpty ? nil : found.reduce(0) { $0 + $1.count }
    }

    var last: Place? {
        guard let section = rows.keys.max(), let row = rows[section]?.last else { return nil }
        return Place(section: section, row: row.id, occurrence: row.count - 1)
    }

    /// The first from row `index` of the rows here down, in its own section; in the sections after
    /// it, when there is none.
    func first(from index: Int, in built: [TranscriptRow], section: Int) -> Step {
        guard !unread.contains(section) else { return .read(section) }
        let inside = Dictionary((rows[section] ?? []).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        if !inside.isEmpty, index < built.count, let row = built[index...].lazy.compactMap({ inside[$0.id] }).first {
            return .at(Place(section: section, row: row.id, occurrence: 0))
        }
        return next(from: section, step: 1)
    }

    /// The nearest in the sections after this one, or before it; nil, from the end they begin at.
    func next(from section: Int?, step: Int) -> Step {
        let ahead = (Array(rows.keys) + unread).filter { key in section.map { step > 0 ? key > $0 : key < $0 } ?? true }
        guard let nearest = step > 0 ? ahead.min() : ahead.max() else { return .none }
        guard !unread.contains(nearest), let row = step > 0 ? rows[nearest]?.first : rows[nearest]?.last else { return .read(nearest) }
        return .at(Place(section: nearest, row: row.id, occurrence: step > 0 ? 0 : row.count - 1))
    }

    /// The one after, or before, round from the end to the start.
    func next(from place: Place, step: Int) -> Step {
        let inside = rows[place.section] ?? []
        if let at = inside.firstIndex(where: { $0.id == place.row }) {
            let occurrence = place.occurrence + step
            if occurrence >= 0, occurrence < inside[at].count { return .at(Place(section: place.section, row: place.row, occurrence: occurrence)) }
            if inside.indices.contains(at + step) {
                let row = inside[at + step]
                return .at(Place(section: place.section, row: row.id, occurrence: step > 0 ? 0 : row.count - 1))
            }
        }
        let on = next(from: place.section, step: step)
        return on == .none ? next(from: nil, step: step) : on
    }
}
