import Foundation
import OrZenKit

extension TranscriptLayout {
    /// Many rows new at once, a section fetched or a conversation opened: their texts and tables
    /// measured on several cores, ahead of the pass that goes through the rows. A section of a
    /// hundred items took 100 ms on one, and the text flung past it showed blank (2026-12-14).
    static func measuredAhead(_ rows: [TranscriptRow], input: LayoutInput, texts: [String: MeasuredText], tables: [String: MeasuredTable])
        -> (texts: [String: MeasuredText], tables: [String: MeasuredTable]) {
        let new = rows.reversed().filter { row in
            switch row.content {
            case .space, .block(.math): false
            case .block(.table): tables[row.id]?.content != row.content
            case .user, .detail, .notice, .block: texts[row.id]?.shows(row) != true
            default: false
            }
        }
        let parts = min(4, ProcessInfo.processInfo.activeProcessorCount)
        guard new.count >= 24, parts > 1 else { return ([:], [:]) }
        let found = Measured()
        DispatchQueue.concurrentPerform(iterations: parts) { part in
            // Each has its own share of the rows, every `parts`th, so long texts fall to all of them.
            LayoutScale.$building.withValue(input.fontScale) {
                let measurer = TextMeasurer()
                var texts: [String: MeasuredText] = [:], tables: [String: MeasuredTable] = [:]
                for at in stride(from: part, to: new.count, by: parts) {
                    let row = new[at]
                    if case .block(.table) = row.content {
                        tables[row.id] = MeasuredTable(content: row.content, height: contentHeight(row, width: input.width, text: nil, opened: [], scope: input.imageScope, measurer: measurer))
                    } else {
                        texts[row.id] = text(for: row, width: input.width, cached: nil, measurer: measurer, layOut: at < laidOutRows)
                    }
                }
                found.add(texts, tables)
            }
        }
        return (found.texts, found.tables)
    }

    private final class Measured: @unchecked Sendable {
        private let lock = NSLock()
        private(set) var texts: [String: MeasuredText] = [:], tables: [String: MeasuredTable] = [:]
        func add(_ texts: [String: MeasuredText], _ tables: [String: MeasuredTable]) {
            lock.withLock {
                self.texts.merge(texts) { $1 }
                self.tables.merge(tables) { $1 }
            }
        }
    }
}
