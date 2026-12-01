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

    /// Each answer row's words as last shown, and those fading in.
    private var shown: [String: String] = [:]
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
    func note(_ rows: [TranscriptRow], texts: [String: MeasuredText], live: Set<String>, initial: Bool, still: Bool, now: CFTimeInterval) {
        let fades = !initial && !live.isEmpty && !still
        var next: [String: String] = [:]
        for row in rows {
            guard case .block(let block) = row.content, Self.isText(block), let text = texts[row.id]?.text.string else { continue }
            next[row.id] = text
            guard fades, let item = row.id.split(separator: "#").first.map(String.init), live.contains(item) else { continue }
            let before = shown[row.id] ?? ""
            let old = before.utf16.count, new = text.utf16.count
            // Words rewritten, as emphasis closing, show as they are.
            guard new > old, text.hasPrefix(before) else { continue }
            add(NSRange(location: old, length: new - old), of: text as NSString, row: row.id, now: now)
        }
        shown = next
        fading = fading.filter { next[$0.key] != nil }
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
        case .code, .table, .media, .rule: false
        }
    }
}
