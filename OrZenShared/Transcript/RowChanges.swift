import Foundation
import OrZenKit

struct OnScreen {
    var rows: [(id: String, offset: CGFloat)]
    var turnId: String?
    var atBottom: Bool
    var section: (start: Int, share: CGFloat)?
}

extension OnScreen {
    init(_ anchor: ScrollAnchor) {
        self.init(rows: [(anchor.rowId, anchor.offset)], turnId: anchor.turnId, atBottom: anchor.atBottom, section: anchor.section.map { ($0, 0) })
    }
}

struct RowChanges {
    private let old: [TranscriptRow], oldHeights: [CGFloat], new: [TranscriptRow]
    private var stayed: [(before: Int, after: Int)] = []
    private(set) var removed = IndexSet()
    private(set) var inserted = IndexSet()

    init(from old: [TranscriptRow], heights oldHeights: [CGFloat], to new: [TranscriptRow], indexes: [String: Int]) {
        self.old = old
        self.oldHeights = oldHeights
        self.new = new
        stayed.reserveCapacity(min(old.count, new.count))
        var after = 0
        for before in old.indices {
            let id = old[before].id
            guard let now = after < new.count && new[after].id == id ? after : indexes[id], now >= after else { removed.insert(before); continue }
            if now > after { inserted.insert(integersIn: after..<now) }
            stayed.append((before, now))
            after = now + 1
        }
        if after < new.count { inserted.insert(integersIn: after..<new.count) }
    }

    var keepsRows: Bool { removed.isEmpty && inserted.isEmpty }
    var below: Int { inserted.last.map { last in stayed.count - (stayed.firstIndex { $0.after > last } ?? stayed.count) } ?? 0 }

    func changed(heights: [CGFloat], blanks: [RowPlaces.Blank]) -> [Int] {
        var changed: [Int] = [], blank = 0
        for (before, after) in stayed {
            while blank < blanks.count, blanks[blank].row < after { blank += 1 }
            let isBlank = blank < blanks.count && blanks[blank].row == after
            if oldHeights[before] != heights[after] || !isBlank && old[before] != new[after] { changed.append(after) }
        }
        return changed
    }
}

/// Where a build's rows stand, worked out with it off the main thread: gone through there, the
/// blanks of 100 000 items (1170) took 2 ms of each step of an answer (2026-12-14).
struct RowPlaces: Sendable {
    struct Blank: Sendable, Equatable {
        var row: Int
        var start: Int
        var end: Int
    }

    /// Each row's height on whole pixels, at `scale` of them to a point; none while not measured.
    var heights: [CGFloat] = []
    private(set) var scale: CGFloat = 2
    private(set) var blanks: [Blank] = []
    private(set) var spans: [Int: Range<Int>] = [:]

    init() {}

    init(_ rows: [TranscriptRow], sections: [Int?], records: HeldRecords, heights: [String: CGFloat], scale: CGFloat) {
        self.scale = scale
        self.heights = rows.map { TranscriptLayout.onPixels(heights[$0.id] ?? 0, scale: scale) }
        for (index, row) in rows.enumerated() {
            if case .space(let blank) = row.content, let at = records.index(at: blank.start) {
                blanks.append(Blank(row: index, start: blank.start, end: records.end(of: at)))
                note(index, of: blank.start)
            } else if sections.indices.contains(index), let section = sections[index] {
                note(index, of: section)
            }
        }
    }

    mutating func add(height: CGFloat, section: Int?) {
        if let section { note(heights.count, of: section) }
        heights.append(TranscriptLayout.onPixels(height, scale: scale))
    }

    mutating func set(_ heights: [CGFloat], scale: CGFloat) {
        self.heights = heights
        self.scale = scale
    }

    private mutating func note(_ row: Int, of section: Int) {
        guard let span = spans[section] else { spans[section] = row..<(row + 1); return }
        if span.upperBound == row { spans[section] = span.lowerBound..<(row + 1) }
    }
}
