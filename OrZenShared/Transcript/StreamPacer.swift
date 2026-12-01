import Foundation
import OrZenKit

/// An answer arriving shows at an even pace, as Claude's desktop app paces it: the words come in
/// bursts (a model, the network, the Host batching), and shown as they land they jump in by
/// lines. Arrived words are let out in steps of about `stepCharacters`, often enough that what
/// waits is out in about `targetLag`, never more often than `minStep` nor less than `maxStep`.
/// Only the newest answer is paced, only while it is seen arriving: an answer already there,
/// history, what a catch-up brought (opening the conversation, the connection back, the app back
/// from the background) and what came while the transcript was out of sight show at once.
@MainActor
final class StreamPacer {
    static let stepCharacters = 22
    static let targetLag: Double = 0.55
    static let minStep: Double = 0.025
    static let maxStep: Double = 0.15

    /// How much of each paced answer shows, in UTF-16 units.
    private var shown: [String: Int] = [:]
    /// How much of every answer showed after the last build.
    private var known: [String: Int] = [:]
    private var primed = false
    /// The model's catch-ups at the last build (`ConversationModel.catchUps`).
    private var catchUps = 0
    /// The transcript went out of sight: the next build shows everything as it is.
    private var settle = false
    private var timer: Timer?
    /// A step went out: the rows are built again.
    var onStep: (() -> Void)?

    /// The answers let out since the conversation opened: words they gain are new on screen.
    private(set) var live: Set<String> = []

    /// Another conversation: what it has is shown as it is.
    func reset() {
        showAll()
        known = [:]
        primed = false
        settle = false
    }

    /// Out of sight: what is on its way shows at once, and the next build moves nothing.
    func showAll() {
        shown = [:]
        live = []
        settle = true
        timer?.invalidate()
        timer = nil
    }

    /// The items as they show now: the newest answer being let out cut to what is out. The newest
    /// answer of a running turn that is new, or grew, is let out from what showed of it, when it is
    /// `seen` and the words came as they were said rather than by a catch-up (`catchUps`, the
    /// model's count of them). `quiet`: this build shows what it has at once, nothing moving in.
    func pace(_ items: [Item], turns: [String: Turn], catchUps: Int, seen: Bool) -> (items: [Item], quiet: Bool) {
        let caughtUp = catchUps != self.catchUps
        self.catchUps = catchUps
        guard primed, seen, !caughtUp, !settle else {
            let wasPrimed = primed
            showAll()
            settle = false
            primed = true
            for item in items where item.kind == "assistant" { known[item.id] = item.text.utf16.count }
            return (items, wasPrimed)
        }
        let newest = items.filter { $0.kind == "assistant" }.max { $0.position < $1.position }?.id
        var paced = items
        for index in paced.indices where paced[index].kind == "assistant" {
            let item = paced[index]
            let length = item.text.utf16.count
            // An older answer still on its way shows in full once a newer one comes.
            if item.id != newest, shown[item.id] != nil { shown[item.id] = nil }
            if item.id == newest, shown[item.id] == nil, length > (known[item.id] ?? 0),
               item.status == "running" || item.turnId.flatMap({ turns[$0] })?.status == "running" {
                shown[item.id] = known[item.id] ?? 0
                live = [item.id]
            }
            if let out = shown[item.id], out < length {
                paced[index] = Self.cut(item, to: out)
            } else if shown[item.id] != nil, item.status != "running" {
                // Out in full and no longer growing.
                shown[item.id] = nil
            }
            known[item.id] = paced[index].text.utf16.count
        }
        schedule(items)
        return (paced, false)
    }

    private func schedule(_ items: [Item]) {
        guard timer == nil else { return }
        let waiting = items.lazy.compactMap { item in self.shown[item.id].map { item.text.utf16.count - $0 } }.max() ?? 0
        guard waiting > 0 else { return }
        let steps = max(1, Double(waiting) / Double(Self.stepCharacters))
        let interval = min(Self.maxStep, max(Self.minStep, Self.targetLag / steps))
        let timer = Timer(timeInterval: interval, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.step() }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    /// One step out for every paced answer; the build that follows schedules the next.
    private func step() {
        timer = nil
        for (id, out) in shown {
            shown[id] = out + Self.stepCharacters
        }
        onStep?()
    }

    /// The item with only its first `length` UTF-16 units, ending on a whole character, and just
    /// after a space or a stop when one is a few characters back: a word is not cut in two.
    private static func cut(_ item: Item, to length: Int) -> Item {
        guard case .object(var data) = item.data else { return item }
        let text = item.text
        let utf16 = text.utf16
        let at = utf16.index(utf16.startIndex, offsetBy: min(length, utf16.count))
        var end = at < text.endIndex ? text.rangeOfComposedCharacterSequence(at: at).lowerBound : text.endIndex
        var back = end
        for _ in 0..<8 where back > text.startIndex {
            let previous = text.index(before: back)
            if text[previous].isWhitespace || text[previous].isPunctuation { end = back; break }
            back = previous
        }
        var item = item
        data["text"] = .string(String(text[..<end]))
        item.data = .object(data)
        return item
    }
}
