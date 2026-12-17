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
    static let behind: ClosedRange<Double> = 0.35...0.7
    static let easing: Double = 0.3
    static let closingEasing: Double = 0.1
    static let ahead: Double = 0.35
    static let stretch: Double = 0.12
    static let lead: Double = 0.22
    static let response: CGFloat = 0.7
    static let closing: Double = 0.35
    static let least: Double = 60

    private(set) var live: String?
    private var arrived = 0
    private var out = 0
    private var coming = false
    private var working = false
    /// How much of every answer showed after the last build.
    private var known: [String: Int] = [:]
    private var primed = false
    private var catchUps = 0
    private var settle = false

    private(set) var path: AnswerPath?
    private(set) var place: Double?
    private var speed = 0.0
    private var last: CFTimeInterval = 0
    private var came: CFTimeInterval = 0
    private var gap = 0.1
    private var asked: CFTimeInterval = 0
    private var building = false
    var onStep: (() -> Void)?

    var progress: (id: String, out: Int, waiting: Int)? { path.map { ($0.answer, $0.out, arrived - $0.out) } }

    var arriving: (answer: String, out: Int)? { live.map { ($0, known[$0] ?? 0) } }

    func reset() {
        showAll()
        known = [:]
        primed = false
        settle = false
    }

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

    private static let first = 24

    private func begin(_ id: String) {
        live = id
        out = known[id] ?? 0
        path = nil
        place = out == 0 ? 0 : nil
        speed = 0
        arrived = out
        came = CACurrentMediaTime()
        gap = 0.1
        last = came
    }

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

    func laid(_ path: AnswerPath?) {
        guard let path, path.answer == live else { return }
        building = false
        self.path = path
        place = min(place ?? Double(path.length), Double(path.length))
    }

    func resume(at now: CFTimeInterval) { last = now }

    var isGoing: Bool {
        guard live != nil, let path, let place else { return false }
        return place < Double(path.length) || out < arrived
    }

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
        self.place = min(Double(path.length), place + speed * step)
        letOut(now)
        return past < 0.6
    }

    private func letOut(_ now: CFTimeInterval) {
        guard let path, let place, out < arrived, now - asked >= (building ? 0.5 : 0.08) else { return }
        let here = Double(path.length) - place, wanted = speed * Self.ahead + 10
        guard here < wanted else { return }
        out = min(arrived, out + Int(wanted - here + speed * Self.stretch) + 12)
        asked = now
        building = true
        onStep?()
    }

    var lift: CGFloat {
        guard live != nil, let path, let place else { return 0 }
        return path.lift(at: min(Double(path.length), place + speed * Self.lead), coming: coming, working: working)
    }

    var room: CGFloat { live != nil && (coming || working) ? path?.next ?? 0 : 0 }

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
