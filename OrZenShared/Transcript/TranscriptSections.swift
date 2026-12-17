import OrZenKit
import SwiftUI

extension TranscriptRows {
    private var ahead: CGFloat { isMoving && !pinned ? 5 : 2.5 }
    private static var away: CGFloat { 10 }
    private static var most: Int { 400 }

    func blank(_ row: TranscriptRow) -> Int? {
        if case .space(let blank) = row.content { blank.start } else { nil }
    }

    func section(ofRow index: Int) -> Int? {
        guard rowSections.indices.contains(index) else { return nil }
        return rowSections[index] ?? blank(rows[index])
    }

    func share(ofRow index: Int, offset: CGFloat) -> (start: Int, share: CGFloat)? {
        guard let start = section(ofRow: index), let span = spans[start] else { return nil }
        let heights = rowHeights
        let above = span.lowerBound < index ? heights[span.lowerBound..<index].reduce(0, +) : 0
        let whole = heights[span].reduce(0, +)
        return (start, whole > 0 ? min(1, max(0, (above - offset) / whole)) : 0)
    }

    func spot(inSection start: Int, share: CGFloat) -> (index: Int, offset: CGFloat)? {
        guard let span = spans[start] ?? sectionHolding(start) else { return next(after: start).map { ($0, 0) } }
        let heights = rowHeights
        var left = heights[span].reduce(0, +) * share
        for index in span {
            if left < heights[index] { return (index, -left) }
            left -= heights[index]
        }
        return (span.upperBound - 1, 0)
    }

    private func next(after start: Int) -> Int? {
        guard let records = model?.records, let index = records.index(at: start) else { return nil }
        return records.outline[(index + 1)...].lazy.compactMap { self.spans[$0.start]?.lowerBound }.first ?? (rows.isEmpty ? nil : rows.count - 1)
    }

    /// The rows of the section a position is in, when the conversation is cut otherwise by now.
    private func sectionHolding(_ position: Int) -> Range<Int>? {
        guard let records = model?.records, let index = records.index(at: position) else { return nil }
        return spans[records.outline[index].start]
    }

    func sectionsMoved() {
        guard let model, host?.offers("conversation.sections") == true, model.records.isSectioned, sectionsDue == nil else { return }
        let due = DispatchWorkItem { [weak self] in
            self?.sectionsDue = nil
            self?.fetchSections()
        }
        sectionsDue = due
        DispatchQueue.main.async(execute: due)
    }

    private func fetchSections() {
        guard let model, let host, let visible = visibleRows(), !rows.isEmpty else { return }
        if ownTurnsOnly { return fetchOwnTurns() }
        guard !model.records.layout.spaces.isEmpty || model.records.held.count > 6 else { return }
        let screen = max(200, visible.height), heights = rowHeights
        func sections(within reach: CGFloat, most: Int) -> [Int] {
            var found: [(start: Int, distance: CGFloat)] = []
            func walk(_ indexes: some Sequence<Int>, from distance: CGFloat) {
                var distance = distance
                for index in indexes {
                    guard distance <= reach else { return }
                    if let start = section(ofRow: index), found.last?.start != start { found.append((start, max(0, distance))) }
                    distance += heights[index]
                }
            }
            walk(visible.rows, from: -visible.height)
            walk(stride(from: visible.rows.lowerBound - 1, through: 0, by: -1), from: 0)
            walk(stride(from: visible.rows.upperBound, to: rows.count, by: 1), from: 0)
            var items = 0
            return found.sorted { $0.distance < $1.distance }.prefix { section in
                defer { items += model.records.index(at: section.start).map { model.records.outline[$0].items } ?? 0 }
                return items < most || section.distance < screen
            }.map(\.start)
        }
        let near = sections(within: screen * ahead, most: Self.most)
        let folds = host.conversations[model.id]?.isCoordinator == true
        let wanted = model.records.reach(from: Set(near).union(needed), foldsExchanges: folds).union(heldByReader)
        model.keep(wanted, for: listener, besides: true)
        let missing = wanted.subtracting(model.records.held).filter { model.canFetchSection($0) }
        if !missing.isEmpty {
            let onScreen = Set(visible.rows.compactMap { section(ofRow: $0) }).intersection(missing)
            let next = onScreen.isEmpty
                ? needed.intersection(missing) + near.filter { missing.contains($0) && !needed.contains($0) } + missing.subtracting(near).subtracting(needed).sorted()
                : Array(onScreen)
            host.fetchSections(Array(next.prefix(onScreen.isEmpty ? 4 : 2)), of: model) { [weak self] in self?.sectionsMoved() }
        }
        // Those far off go, some at once, also while the text moves: the scroll bar dragged through a
        // long conversation held 17,000 items, each build taking half a second (2026-12-14). Then only
        // those behind: some left ahead from an earlier place would be read again as it gets there.
        model.keep(withFolded(wanted.union(sections(within: screen * Self.away, most: Self.most * 2))), for: listener)
        if let place = section(ofRow: visible.rows.lowerBound), place != passed.place { passed = (place, place < passed.place) }
        let going = model.sectionsNotKept.filter { !isMoving || pinned || (passed.upward ? $0 > passed.place : $0 < passed.place) }
        if going.count >= (isMoving ? 8 : 4) { model.drop(going) }
    }

    /// With the sections held beside these that have no row of their own, folded away into another's
    /// line: as near the screen as their neighbours are. Let go, each was a blank on screen again, and
    /// read again, twenty times a second (2026-12-14).
    private func withFolded(_ near: Set<Int>) -> Set<Int> {
        guard let held = model?.records.held.sorted() else { return near }
        var kept = near, folded: [Int] = [], before = false
        for start in held {
            guard spans[start] != nil else { folded.append(start); continue }
            let here = near.contains(start)
            if before || here { kept.formUnion(folded) }
            (folded, before) = ([], here)
        }
        if before { kept.formUnion(folded) }
        return kept
    }

    private var heldByReader: Set<Int> {
        guard let model, let chosen = chosenRows, let first = section(ofRow: chosen.lowerBound), let last = section(ofRow: chosen.upperBound) else { return needed }
        return needed.union(model.records.outline.lazy.map(\.start).filter { first <= $0 && $0 <= last })
    }

    private func fetchOwnTurns() {
        guard let model, let host, let first = model.records.held.min() else { return }
        model.keep(model.records.held.union(model.records.outline.prefix { $0.start < first }.suffix(1).map(\.start)), for: listener)
        guard let index = model.records.index(at: first), index > 0,
              !model.turns.values.contains(where: { $0.copiedFrom != nil && model.records.sections(of: $0.id).map { $0.upperBound <= index } ?? false }) else { return }
        let prev = model.records.outline[index - 1].start
        guard model.canFetchSection(prev) else { return }
        host.fetchSections([prev], of: model) { [weak self] in self?.sectionsMoved() }
    }

    func reveal(_ position: Int, then: @escaping () -> Void) {
        guard let records = model?.records, let index = records.index(at: position) else { return then() }
        let start = records.outline[index].start
        revealing = nil
        if records.held.contains(start), spans[start].map({ blank(rows[$0.lowerBound]) == nil }) ?? (shownRevision == model?.revision) { return then() }
        needed = [start]
        revealing = (start, then)
        sectionsMoved()
    }

    func sectionsBuilt() {
        if let waiting = revealing, model?.records.held.contains(waiting.start) == true, spans[waiting.start].map({ rows[$0.lowerBound] }).flatMap(blank) == nil {
            revealing = nil
            needed = []
            waiting.then()
        }
        if chosenRows?.contains(where: { blank(rows[$0]) != nil }) != true { let came = chosenCame; chosenCame = nil; came?() }
        sectionsMoved()
    }
}

struct VisibleRows {
    var rows: Range<Int>
    var height: CGFloat
}
