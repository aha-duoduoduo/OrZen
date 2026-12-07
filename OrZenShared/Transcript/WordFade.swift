import Foundation
import OrZenKit

/// When each new word of an arriving answer fades in, as Claude's desktop app has it: each word
/// from clear to its color over `duration`, evenly, a little after the one before it (`stagger`
/// per character), never more than `maxAhead` after it arrived. What lies between two words (a
/// space, a stop) comes with the word before it. Each app draws the words as bright as this says.
@MainActor
final class WordFade {
    static let duration: CFTimeInterval = 0.2
    static let stagger: CFTimeInterval = 0.0025
    static let maxAhead: CFTimeInterval = 0.6

    private struct Word {
        var range: NSRange
        var start: CFTimeInterval
    }

    /// Each row's text as last shown, and the words fading in.
    private var shown: [String: MeasuredText] = [:]
    private var fading: [String: [Word]] = [:]
    /// When the last word given a start starts.
    private var lastStart: CFTimeInterval = 0

    /// The rows with words fading in.
    var rows: Set<String> { Set(fading.keys) }
    var isEmpty: Bool { fading.isEmpty }

    /// Another conversation: nothing of it fades.
    func reset() {
        shown = [:]
        fading = [:]
    }

    /// The rows of a build: words that `live` answers gained since the last one fade in.
    /// `initial`: a conversation's first rows, which show as they are; `still`: the system asks for
    /// less motion, and nothing fades.
    /// Only the live answers' rows are read, found by their ids (`TranscriptBuilder.appendText`
    /// numbers an answer's blocks from 0): every build of a 500-turn conversation reading every
    /// row took 3 ms of the main thread (2026-12-04).
    func note(_ rows: [TranscriptRow], indexes: [String: Int], texts: [String: MeasuredText], live: Set<String>, initial: Bool, still: Bool,
              now: CFTimeInterval) {
        let before = shown
        shown = texts
        fading = fading.filter { id, _ in texts[id] != nil }
        guard !initial, !live.isEmpty, !still else { return }
        for item in live {
            var block = 0
            while let index = indexes["\(item)#\(block)"] {
                block += 1
                let row = rows[index]
                guard case .block(let content) = row.content, Self.isText(content), let measured = texts[row.id], before[row.id] !== measured else { continue }
                let text = measured.text.string, earlier = before[row.id]?.text.string ?? ""
                let old = earlier.utf16.count, new = text.utf16.count
                // Words rewritten, as emphasis closing, show as they are.
                guard new > old, text.hasPrefix(earlier) else { continue }
                add(NSRange(location: old, length: new - old), of: text as NSString, row: row.id, now: now)
            }
        }
    }

    private func add(_ range: NSRange, of text: NSString, row: String, now: CFTimeInterval) {
        var starts: [Int] = [range.location]
        text.enumerateSubstrings(in: range, options: [.byWords, .substringNotRequired]) { _, word, _, _ in
            if word.location > range.location { starts.append(word.location) }
        }
        let base = max(now, lastStart)
        var words: [Word] = []
        for (index, start) in starts.enumerated() {
            let end = index + 1 < starts.count ? starts[index + 1] : NSMaxRange(range)
            let begins = min(base + Double(start - range.location) * Self.stagger, now + Self.maxAhead)
            words.append(Word(range: NSRange(location: start, length: end - start), start: begins))
        }
        lastStart = min(base + Double(range.length) * Self.stagger, now + Self.maxAhead)
        fading[row, default: []].append(contentsOf: words)
    }

    /// A row's fading words and how much of each shows, 0 to 1; nil when none of it fades.
    func words(_ id: String, at now: CFTimeInterval) -> [(range: NSRange, shown: CGFloat)]? {
        fading[id].map { words in words.map { ($0.range, CGFloat(min(1, max(0, (now - $0.start) / Self.duration)))) } }
    }

    /// Words in full now are no longer fading.
    func prune(at now: CFTimeInterval) {
        fading = fading.compactMapValues { words in
            let left = words.filter { now - $0.start < Self.duration }
            return left.isEmpty ? nil : left
        }
    }

    /// The blocks a row shows as text.
    private static func isText(_ block: MarkdownBlock) -> Bool {
        switch block {
        case .paragraph, .heading, .list, .quote: true
        case .code, .table, .math, .media, .rule: false
        }
    }
}
