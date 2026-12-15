import CoreGraphics
import OrZenKit

/// How high the rows are of the sections of a conversation not on this device, so that its
/// scroller shows all of it from the moment it opens: as they were when last laid out here, else
/// told from the Host's counts (`RowShape`), set right by how far those are off for the sections
/// that are here.
struct SectionHeights: Codable, Sendable {
    struct Known: Codable, Sendable {
        var seq: Int
        var height: CGFloat
        /// The turns with a part in it whose work was in sight.
        var open: [String]
    }

    /// What the heights were measured at.
    var width: CGFloat = 0
    var scale: CGFloat = 1
    private(set) var known: [Int: Known] = [:]
    /// Of a section's rows as laid out to what its counts tell; kept once found, so that blanks do
    /// not move as sections come and go.
    private(set) var ratio: CGFloat?

    /// At another width or text size, nothing measured holds.
    mutating func set(width: CGFloat, scale: CGFloat) {
        guard width != self.width || scale != self.scale else { return }
        self = SectionHeights(width: width, scale: scale)
    }

    /// Takes the heights of sections laid out in full, by the rows of a build.
    mutating func note(_ heights: [Int: CGFloat], records: HeldRecords, open: (String) -> Bool) {
        var measured: CGFloat = 0, told: CGFloat = 0
        for (start, height) in heights {
            guard let index = records.index(at: start), records.outline[index].start == start, index + 1 < records.outline.count else { continue }
            let section = records.outline[index], turns = (section.parts ?? []).map(\.turnId).filter(open)
            known[start] = Known(seq: section.seq, height: height, open: turns)
            measured += height
            told += Self.told(section, open: turns, width: width, exchanges: true)
        }
        if ratio == nil, told > 400, measured > 400 { ratio = min(1.6, max(0.6, measured / told)) }
    }

    /// Sections the conversation is no longer cut into.
    mutating func keep(only outline: [Section]) {
        let starts = Set(outline.map(\.start))
        known = known.filter { starts.contains($0.key) }
    }

    /// `folds`: a coordinator, whose exchanges fold into lines.
    func height(of section: Section, open: [String], folds: Bool) -> CGFloat {
        if let known = known[section.start], known.open == open, known.seq == section.seq { return known.height }
        return Self.told(section, open: open, width: width, exchanges: !folds) * (ratio ?? 1)
    }

    /// A line of text at the column's width holds so many of the counts' units, a Chinese character
    /// being two; words are broken before the edge.
    private static func told(_ section: Section, open: [String], width: CGFloat, exchanges: Bool) -> CGFloat {
        var height = told(section.shape, width: width)
        if exchanges { height += told(section.exchange, width: width) } else if section.exchange != nil { height += Theme.metaLine + Theme.gap(.exchange) }
        for part in section.parts ?? [] where open.contains(part.turnId) { height += told(part.opened, width: width) }
        return height
    }

    private static func told(_ shape: RowShape?, width: CGFloat) -> CGFloat {
        guard let shape else { return 0 }
        func lines(_ written: Int, _ units: Int, _ width: CGFloat) -> CGFloat {
            max(CGFloat(written), CGFloat(units) * Theme.readSize * 0.5 / max(1, width) + CGFloat(written) * 0.4) * Theme.readLine
        }
        var height: CGFloat = 0
        if shape.messages > 0 {
            height += lines(shape.messageLines, shape.messageUnits, width * Theme.bubbleMaxShare - Theme.bubblePadding.left - Theme.bubblePadding.right)
                + CGFloat(shape.messages) * (Theme.bubblePadding.top + Theme.bubblePadding.bottom + Theme.gap(.exchange) + Theme.gap(.turn))
        }
        height += lines(shape.lines, shape.units, width) + CGFloat(shape.blocks) * Theme.gap(.item)
        height += CGFloat(shape.code) * Theme.codeLine + CGFloat(shape.rows) * (Theme.tableLine + TableLayout.padding * 2)
        return height + CGFloat(shape.small) * (Theme.metaLine + Theme.gap(.step))
    }
}
