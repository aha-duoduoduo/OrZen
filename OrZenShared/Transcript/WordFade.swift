import Foundation
import OrZenKit

/// When each word of an arriving answer fades in: as the place the answer shows up to comes to it
/// (`StreamPacer`), from clear to its color over `duration`, evenly. What lies between two words (a
/// space, a stop) comes with the word before it. Words laid out further on do not show yet.
@MainActor
final class WordFade {
    static let duration: CFTimeInterval = 0.2

    private struct Word {
        var row: String
        var range: NSRange
        /// Where it starts in the answer (`AnswerPath`).
        var place: Int
        var start: CFTimeInterval = 0
    }

    private var answer: String?
    private var fading: [Word] = []
    /// The words to come, and how long each row of them is.
    private var waiting: [Word] = []
    private var lengths: [String: Int] = [:]
    /// The answer's words up to here have come, or are coming.
    private var lit = 0

    /// The rows with words fading in.
    var rows: Set<String> { Set(fading.map(\.row)) }
    var isEmpty: Bool { fading.isEmpty }

    /// Another conversation, or all of it at once: nothing fades.
    func reset() {
        answer = nil
        fading = []
        waiting = []
        lengths = [:]
    }

    /// The answer as laid out now, shown up to `place`: what is further on waits. What had come
    /// stays as it is, also when marks closing changed the words.
    func take(_ path: AnswerPath, shownTo place: Double) {
        if answer != path.answer {
            reset()
            answer = path.answer
            lit = Int(place)
        }
        waiting = []
        lengths = [:]
        for block in path.blocks {
            guard let words = block.words else { continue }
            let text = words as NSString
            lengths[block.row] = text.length
            let from = max(0, lit - block.start)
            guard from < text.length else { continue }
            var starts = [from]
            text.enumerateSubstrings(in: NSRange(location: from, length: text.length - from), options: [.byWords, .substringNotRequired]) { _, word, _, _ in
                if word.location > from { starts.append(word.location) }
            }
            for (index, start) in starts.enumerated() {
                let end = index + 1 < starts.count ? starts[index + 1] : text.length
                waiting.append(Word(row: block.row, range: NSRange(location: start, length: end - start), place: block.start + start))
            }
        }
    }

    /// The answer shows up to `place` from now on.
    func light(to place: Double, at now: CFTimeInterval) {
        let come = waiting.prefix { Double($0.place) < place }
        guard let last = come.last else { return }
        lit = last.place + last.range.length
        for var word in come {
            word.start = now
            fading.append(word)
        }
        waiting.removeFirst(come.count)
    }

    /// A row's words that do not show in full and how much of each does, 0 to 1; those still to
    /// come last, as one. Nil when all of it shows.
    func words(_ id: String, at now: CFTimeInterval) -> ArrivingWords? {
        var words = fading.filter { $0.row == id }.map { ($0.range, CGFloat(min(1, max(0, (now - $0.start) / Self.duration)))) }
        if let first = waiting.first(where: { $0.row == id })?.range.location, let length = lengths[id] {
            words.append((NSRange(location: first, length: length - first), 0))
        }
        return words.isEmpty ? nil : words
    }

    #if ORZEN_TEST_HOOKS
    /// How many characters laid out do not show yet, a half-faded one a half.
    func hidden(at now: CFTimeInterval) -> Double {
        Set(fading.map(\.row)).union(waiting.map(\.row)).reduce(0) { total, row in
            (words(row, at: now) ?? []).reduce(total) { $0 + Double($1.range.length) * (1 - Double($1.shown)) }
        }
    }
    #endif

    /// Words in full now are no longer fading.
    func prune(at now: CFTimeInterval) {
        fading.removeAll { now - $0.start >= Self.duration }
    }
}
