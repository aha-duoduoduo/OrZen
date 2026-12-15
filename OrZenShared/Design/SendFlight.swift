import CoreGraphics
import QuartzCore

/// A message sent goes from the composer into the conversation: the words lift out of the field
/// and fly to where the message now shows, a bubble's fill coming in behind them on the way. The
/// words wrap as the field had them, then as the bubble has them: one fades into the other while
/// they fly. The bubble's place is asked for at every frame, so the flight lands where it is as
/// the conversation moves under it; on the Mac, when the conversation jumps, the words catch up
/// over a few frames rather than jump with it. They leave as the bubble shows: at once, or for a
/// new conversation's first message once the Host has made the conversation and it opens, waiting
/// until then where they were, as they were. Each app draws it; this says where and how much of each.
final class SendFlight {
    private let duration: CFTimeInterval
    /// Quick to leave, settling into place: CSS's `cubic-bezier(.2, .9, .25, 1)`.
    private static let curve = CubicBezier(0.2, 0.9, 0.25, 1)
    /// The same for an animation the system runs.
    static var timing: CAMediaTimingFunction { CAMediaTimingFunction(controlPoints: 0.2, 0.9, 0.25, 1) }
    /// The parts of the way in which the fill comes in, the words as the field had them go and the
    /// bubble's come.
    static let fillPart = 0...0.4, oldPart = 0...0.3, newPart = 0.2...0.5

    /// How quickly the words catch up with where they should be, a share of the way each second.
    private static let catchUp: Double = 18
    private let catchesUp: Bool
    /// How long the words wait for their bubble before they give up and go.
    private static let patience: CFTimeInterval = 8

    /// Where the words are in the composer, the bubble's padding around them.
    let source: CGRect
    private let created: CFTimeInterval
    /// When they left for the bubble, which they do once it shows.
    private(set) var start: CFTimeInterval?
    /// Where the bubble was last: one gone from sight on the way is landed on where it was.
    private var target: CGRect?
    /// Where they were drawn last, and when.
    private var shown: CGRect?
    private var last: CFTimeInterval = 0
    private var settled = false

    init(source: CGRect, at now: CFTimeInterval, duration: CFTimeInterval = 0.48, catchesUp: Bool = true) {
        self.source = source
        self.duration = duration
        self.catchesUp = catchesUp
        created = now
    }

    struct Look {
        var frame: CGRect
        /// How much of the bubble's fill, the words as the field wrapped them, and the bubble as it
        /// will be (its fill and its words) show.
        var fill: CGFloat
        var old: CGFloat
        var new: CGFloat
    }

    /// Its time is up and the words are where the bubble is.
    func isOver(at now: CFTimeInterval) -> Bool { start.map { now - $0 >= duration } == true && settled }

    /// The bubble never showed.
    func gaveUp(at now: CFTimeInterval) -> Bool { start == nil && now - created > Self.patience }

    /// At `now`, flying to the bubble at `bubble`; with none yet, waiting where they were.
    func look(at now: CFTimeInterval, bubble: CGRect?) -> Look {
        if let bubble { target = bubble }
        guard let target else { return Look(frame: source, fill: 0, old: 1, new: 0) }
        if start == nil { start = now }
        var look = place(at: now, target: target)
        let wanted = look.frame
        if catchesUp, let shown {
            let share = CGFloat(min(1, max(0, now - last) * Self.catchUp))
            func near(_ a: CGFloat, _ b: CGFloat) -> CGFloat { a + (b - a) * share }
            look.frame = CGRect(x: near(shown.minX, wanted.minX), y: near(shown.minY, wanted.minY),
                                width: near(shown.width, wanted.width), height: near(shown.height, wanted.height))
        }
        settled = abs(look.frame.minX - wanted.minX) < 0.5 && abs(look.frame.minY - wanted.minY) < 0.5
            && abs(look.frame.width - wanted.width) < 0.5 && abs(look.frame.height - wanted.height) < 0.5
        shown = look.frame
        last = now
        return look
    }

    private func place(at now: CFTimeInterval, target to: CGRect) -> Look {
        let time = min(1, max(0, (now - (start ?? now)) / duration))
        let move = Self.curve.value(at: time)
        func mix(_ a: CGFloat, _ b: CGFloat) -> CGFloat { a + (b - a) * move }
        let frame = CGRect(x: mix(source.minX, to.minX), y: mix(source.minY, to.minY),
                           width: mix(source.width, to.width), height: mix(source.height, to.height))
        func ramp(_ part: ClosedRange<Double>) -> CGFloat { CGFloat(min(1, max(0, (time - part.lowerBound) / (part.upperBound - part.lowerBound)))) }
        return Look(frame: frame, fill: ramp(Self.fillPart), old: 1 - ramp(Self.oldPart), new: ramp(Self.newPart))
    }
}

/// A CSS timing curve: how far along, for how much of the time has passed.
struct CubicBezier {
    private let x1, y1, x2, y2: Double

    init(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double) {
        self.x1 = x1; self.y1 = y1; self.x2 = x2; self.y2 = y2
    }

    func value(at time: Double) -> CGFloat {
        guard time > 0 else { return 0 }
        guard time < 1 else { return 1 }
        // The curve's parameter for this time, by Newton's method, then the value there.
        var t = time
        for _ in 0..<8 {
            let x = Self.point(t, x1, x2) - time
            let slope = Self.slope(t, x1, x2)
            guard abs(x) > 1e-6, abs(slope) > 1e-6 else { break }
            t -= x / slope
        }
        return CGFloat(Self.point(min(1, max(0, t)), y1, y2))
    }

    private static func point(_ t: Double, _ a: Double, _ b: Double) -> Double {
        3 * a * t * (1 - t) * (1 - t) + 3 * b * t * t * (1 - t) + t * t * t
    }

    private static func slope(_ t: Double, _ a: Double, _ b: Double) -> Double {
        3 * a * (1 - t) * (1 - t) + 6 * (b - a) * t * (1 - t) + 3 * (1 - b) * t * t
    }
}
