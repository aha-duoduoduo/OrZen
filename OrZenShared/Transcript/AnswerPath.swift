import Foundation
import OrZenKit

/// Where the lines of the answer being let out stand, made with the rows off the main thread: its
/// words come in along it and the foot follows at the same pace, line by line (`StreamPacer`).
/// Places in the answer count the characters its rows show, one more at the end of each line and row.
struct AnswerPath: Sendable {
    struct Line: Sendable {
        var start: Int
        var end: Int
        /// How far its foot is above the last row's.
        var below: CGFloat
    }

    struct Block: Sendable {
        var row: String
        var start: Int
        /// The row's words come in one by one; code, a table or a picture show as they are laid out.
        var words: String?
    }

    var answer: String
    /// How much of the answer as written it was made from, in UTF-16 units.
    var out: Int
    private(set) var blocks: [Block] = []
    private(set) var lines: [Line] = []
    private(set) var length = 0
    /// How high a further line of the last row would be, and how much of its last line is taken.
    private(set) var next: CGFloat = 0
    private(set) var fill: CGFloat = 0

    init(_ answer: String, out: Int, rows: [TranscriptRow], indexes: [String: Int], heights: [CGFloat], texts: [String: MeasuredText], opened: Set<String>) {
        self.answer = answer
        self.out = out
        var index = [Int](), block = 0
        while let found = indexes["\(answer)#\(block)"] { index.append(found); block += 1 }
        guard let last = index.last else { return }
        // Rows between an answer's own are none of it, but stand between its lines all the same.
        var below = heights[(last + 1)...].reduce(0, +), feet: [CGFloat] = [], at = last
        for row in index.reversed() {
            while at > row { below += heights[at]; at -= 1 }
            feet.append(below)
        }
        for (row, foot) in zip(index, feet.reversed()) {
            add(rows[row], foot: foot, height: heights[row] - Theme.gap(rows[row].gap), text: texts[rows[row].id], folded: TranscriptLayout.isFolded(rows[row], opened: opened))
        }
    }

    private mutating func add(_ row: TranscriptRow, foot: CGFloat, height: CGFloat, text: MeasuredText?, folded: Bool) {
        guard case .block(let block) = row.content else { return }
        let start = length
        if let text, !text.lines.isEmpty {
            blocks.append(Block(row: row.id, start: start, words: text.text.string))
            for line in text.lines { append(to: start + line.end, below: foot + max(0, height - line.foot)) }
            let last = text.lines[text.lines.count - 1]
            next = last.height
            fill = min(1, last.width / max(1, text.width))
            length += 1
            return
        }
        blocks.append(Block(row: row.id, start: start))
        switch block {
        case .code(_, let code, _):
            let lines = code.split(separator: "\n", omittingEmptySubsequences: false).map(\.utf16.count)
            evenly(lines, foot: foot, height: Theme.codeLine, most: folded ? Theme.codeFoldLines : .max)
            if folded { next = 0 }
        case .table(_, let header, let body, _):
            let cells = { (row: [[InlineRun]]) in row.reduce(0) { $0 + $1.reduce(1) { $0 + $1.text.utf16.count } } }
            evenly(([header] + body).map(cells), foot: foot, height: height / CGFloat(body.count + 1), most: .max)
        default:
            append(to: start + 1, below: foot)
            next = 0
            fill = 0
        }
    }

    /// Lines all as high, up to the `most`th.
    private mutating func evenly(_ lengths: [Int], foot: CGFloat, height: CGFloat, most: Int) {
        let shown = min(most, lengths.count)
        for (index, length) in lengths.enumerated() {
            append(to: self.length + length + 1, below: foot + CGFloat(max(0, shown - 1 - index)) * height)
        }
        let usual = max(8, lengths.reduce(0, +) / max(1, lengths.count))
        next = height
        fill = min(1, CGFloat(lengths.last ?? 0) / CGFloat(usual))
    }

    private mutating func append(to end: Int, below: CGFloat) {
        guard end > length else { return }
        lines.append(Line(start: length, end: end, below: below))
        length = end
    }

    /// A row of this height went in under it.
    mutating func raise(by height: CGFloat) {
        for index in lines.indices { lines[index].below += height }
    }

    /// How much of what is laid out lies below the foot followed while the answer shows up to
    /// `place`: the foot goes from a line's to the next one's as the line fills, so it moves as
    /// evenly as the words come. More of the answer `coming`, or of its turn (`working`), what
    /// stands under the answer stays in sight, and with nothing there room for a further line
    /// opens as the last one fills: less than 0. Once the turn is over, what follows the answer
    /// comes up with its last line.
    func lift(at place: Double, coming: Bool, working: Bool) -> CGFloat {
        guard let last = lines.last else { return 0 }
        let index = line(at: place), line = lines[index]
        let share = CGFloat(min(1, max(0, (place - Double(line.start)) / Double(line.end - line.start))))
        let more = coming || working
        let foot = more ? last.below : 0
        if index < lines.count - 1 { return line.below + (lines[index + 1].below - line.below) * share - foot }
        if !more { return line.below * (1 - share) }
        return coming || line.below < 1 ? -next * fill * share : 0
    }

    private func line(at place: Double) -> Int {
        var low = 0, high = lines.count - 1
        while low < high {
            let middle = (low + high + 1) / 2
            if Double(lines[middle].start) <= place { low = middle } else { high = middle - 1 }
        }
        return low
    }
}

/// A line of a row's text as it is laid out: where it ends, its foot, its height and how wide it is.
struct TextLine: Sendable {
    var end: Int
    var foot: CGFloat
    var height: CGFloat
    var width: CGFloat
}
