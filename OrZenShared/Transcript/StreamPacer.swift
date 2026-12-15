import OrZenKit
import QuartzCore

/// An answer arriving shows at an even pace: the words come in bursts (a model, the network, the
/// Host batching), and shown as they land they jump in by lines. The place the answer shows up to
/// moves along it on the display's clock, as fast as keeps it a little behind what has come
/// (`behind`), its speed only changing over a moment; the words at that place fade in (`WordFade`)
/// and the foot followed goes with it, line by line (`lift`). The rows are built a little ahead of
/// it, a stretch at a time. All of it by the time that passed, so it goes the same at 60 and at 120
/// frames a second, and the same on the Mac and the phone.
/// Only the newest answer is paced, only while it is seen arriving: an answer already there,
/// history, what a catch-up brought (opening the conversation, the connection back, the app back
/// from the background) and what came while the transcript was out of sight show at once.
@MainActor
final class StreamPacer {
    /// Seconds it stays behind what has come: the less, the more evenly the words come.
    static let behind: ClosedRange<Double> = 0.35...0.7
    /// How long its speed takes to change.
    static let easing: Double = 0.3
    /// The same once all of it has come.
    static let closingEasing: Double = 0.1
    /// The rows are laid out this long ahead of it, a stretch of `stretch` at a time.
    static let ahead: Double = 0.35
    static let stretch: Double = 0.12
    /// The foot goes by where it will be this much later: the spring it moves on is as far behind.
    static let lead: Double = 0.22
    /// The spring following the foot of an answer as it comes (`Glide.response`).
    static let response: CGFloat = 0.7
    /// Once all of it has come, the rest is out in about this, no slower than `least` characters a second.
    static let closing: Double = 0.35
    static let least: Double = 60

    /// The answer being let out.
    private(set) var live: String?
    /// How much of it has come, and how much of that is let into the rows, in UTF-16 units.
    private var arrived = 0
    private var out = 0
    /// More of it is to come; its turn goes on.
    private var coming = false
    private var working = false
    /// How much of every answer showed after the last build.
    private var known: [String: Int] = [:]
    private var primed = false
    /// The model's catch-ups at the last build (`ConversationModel.catchUps`).
    private var catchUps = 0
    /// The transcript went out of sight: the next build shows everything as it is.
    private var settle = false

    /// Its lines as last laid out, and the place it shows up to: nil until the part of it that
    /// already showed is laid out.
    private(set) var path: AnswerPath?
    private(set) var place: Double?
    private var speed = 0.0
    private var last: CFTimeInterval = 0
    /// When more came last, and how long it usually takes.
    private var came: CFTimeInterval = 0
    private var gap = 0.1
    /// When more was let into the rows last, and whether they are being built with it.
    private var asked: CFTimeInterval = 0
    private var building = false
    /// How long it stood because the rows were not built yet, in seconds.
    private(set) var starved = 0.0
    /// More goes into the rows: they are built again.
    var onStep: (() -> Void)?

    /// The answer being let out: how much of it is in the rows, and how much more has arrived, as of the last build.
    var progress: (id: String, out: Int, waiting: Int)? { path.map { ($0.answer, $0.out, arrived - $0.out) } }

    /// The answer being let out, as of the last build asked for.
    var arriving: (answer: String, out: Int)? { live.map { ($0, known[$0] ?? 0) } }

    /// Another conversation: what it has is shown as it is.
    func reset() {
        showAll()
        known = [:]
        primed = false
        settle = false
    }

    /// Out of sight: what is on its way shows at once, and the next build moves nothing.
    func showAll() {
        live = nil
        path = nil
        place = nil
        speed = 0
        settle = true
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
        var paced = items, newest: Int?
        for index in items.indices where items[index].kind == "assistant" {
            if newest.map({ items[$0].position < items[index].position }) ?? true { newest = index }
        }
        if let newest {
            let item = items[newest], length = item.text.utf16.count
            working = item.turnId.flatMap { turns[$0] }?.status == "running"
            // An older answer still on its way shows in full once a newer one comes.
            if live != item.id, length > (known[item.id] ?? 0), item.status == "running" || working { begin(item.id) }
            if live == item.id {
                coming = item.status == "running"
                note(length)
                if place != nil, out < min(length, Self.first) { out = min(length, Self.first) }
                if out < length || coming { paced[newest] = Self.cut(item, to: out) }
            }
        }
        for item in paced where item.kind == "assistant" { known[item.id] = item.text.utf16.count }
        return (paced, false)
    }

    /// The first words of a new answer are laid out at once.
    private static let first = 24

    private func begin(_ id: String) {
        live = id
        out = known[id] ?? 0
        path = nil
        // What already showed of it is laid out first: the rest comes in after it.
        place = out == 0 ? 0 : nil
        speed = 0
        arrived = out
        came = CACurrentMediaTime()
        gap = 0.1
        starved = 0
        last = came
    }

    /// Nothing but more words of the answer being let out came: no build is needed for them.
    func take(_ id: String, length: Int) -> Bool {
        guard id == live, coming, path != nil else { return false }
        note(length)
        return true
    }

    private func note(_ length: Int) {
        guard length != arrived else { return }
        let now = CACurrentMediaTime()
        if length > arrived, arrived > 0 { gap = min(1, max(now - came, gap * 0.9)) }
        came = now
        arrived = length
    }

    /// Built rows are about to show.
    func laid(_ path: AnswerPath?) {
        guard let path, path.answer == live else { return }
        building = false
        self.path = path
        place = min(place ?? Double(path.length), Double(path.length))
    }

    /// Frames begin again: the time without them does not count.
    func resume(at now: CFTimeInterval) { last = now }

    /// Something that has come is still to show: frames are wanted.
    var isGoing: Bool {
        guard live != nil, let path, let place else { return false }
        return place < Double(path.length) || out < arrived
    }

    /// On to the frame shown at `now`: false after a long time without one (the display slept), when
    /// what is on its way is better shown at once.
    func advance(to now: CFTimeInterval) -> Bool {
        guard live != nil, let path, let place else { return true }
        let past = now - last
        last = now
        guard past > 0 else { return true }
        let step = min(past, 0.1)
        let left = Double(arrived - path.out) + Double(path.length) - place
        let pace = coming ? left / min(Self.behind.upperBound, max(Self.behind.lowerBound, gap * 1.2)) : max(left / Self.closing, speed)
        speed += (pace - speed) * (1 - exp(-step / (coming ? Self.easing : Self.closingEasing)))
        if !coming { speed = max(speed, Self.least) }
        let next = place + speed * step
        if next > Double(path.length), path.out < out { starved += step }
        self.place = min(Double(path.length), next)
        letOut(now)
        return past < 0.6
    }

    /// Lets the next stretch into the rows once what is laid out reaches no further than `ahead`.
    private func letOut(_ now: CFTimeInterval) {
        guard let path, let place, out < arrived, now - asked >= (building ? 0.5 : 0.08) else { return }
        let here = Double(path.length) - place, wanted = speed * Self.ahead + 10
        guard here < wanted else { return }
        out = min(arrived, out + Int(wanted - here + speed * Self.stretch) + 12)
        asked = now
        building = true
        onStep?()
    }

    /// How much of the rows' foot is not followed yet, as the answer shows now; less than 0, the
    /// room open under it for its next line.
    var lift: CGFloat {
        guard live != nil, let path, let place else { return 0 }
        return path.lift(at: min(Double(path.length), place + speed * Self.lead), coming: coming, working: working)
    }

    /// Room kept under the rows while an answer comes, for `lift` to go into.
    var room: CGFloat { live != nil && (coming || working) ? path?.next ?? 0 : 0 }

    /// The item with only its first `length` UTF-16 units, ending on a whole character, and just
    /// after a space or a stop when one is a few characters back: a word is not cut in two. Nor does
    /// it end in the beginning of a mark (a heading's, a list's, a table's first line), which would
    /// show as text until the rest of it told what it is.
    private static func cut(_ item: Item, to length: Int) -> Item {
        guard case .object(var data) = item.data else { return item }
        let text = item.text
        let utf16 = text.utf16
        let at = utf16.index(utf16.startIndex, offsetBy: min(length, utf16.count))
        var end = at < text.endIndex ? text.rangeOfComposedCharacterSequence(at: at).lowerBound : text.endIndex
        if end < text.endIndex {
            var back = end
            for _ in 0..<8 where back > text.startIndex {
                let previous = text.index(before: back)
                if text[previous].isWhitespace || text[previous].isPunctuation { end = back; break }
                back = previous
            }
        }
        var item = item
        data["text"] = .string(String(StreamedMarks.whole(text[..<end])))
        item.data = .object(data)
        return item
    }
}
