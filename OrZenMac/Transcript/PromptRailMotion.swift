import CoreGraphics
import Foundation

/// How the rail's marks move: the swell's middle is where the pointer is, at each of its moves;
/// how far the dots have grown into lines, and how far each mark has become the one being read,
/// follow where they are going a frame at a time, at the speed they have. An animation started anew
/// at each move of the pointer, a few milliseconds apart, lagged behind it and moved by jerks.
struct PromptRailMotion {
    /// Where the swell's middle is, down the rail.
    private(set) var swell: CGFloat = 0
    /// 0 for dots, 1 for lines swelling around the pointer.
    private(set) var lift: CGFloat = 0
    /// How far each mark has become the one being read, by index; those at 0 are left out.
    private(set) var read: [Int: CGFloat] = [:]
    private var liftTarget: CGFloat = 0, liftSpeed: CGFloat = 0
    private var current: Int?

    /// Growing into lines and settling back into dots takes about this long; the mark being read
    /// changes quicker, as the text scrolls.
    private static let liftResponse: CGFloat = 0.22
    private static let readTime: CGFloat = 0.035

    var isResting: Bool { lift == liftTarget && liftSpeed == 0 && read == settledRead }

    private var settledRead: [Int: CGFloat] { current.map { [$0: 1] } ?? [:] }

    /// The pointer over the marks: the swell grows there, or, already grown, moves there with it.
    mutating func point(at y: CGFloat) {
        swell = y
        liftTarget = 1
    }

    /// The pointer gone: the lines settle back into dots where they are.
    mutating func leave() { liftTarget = 0 }

    mutating func read(_ index: Int?) { current = index }

    /// All where they are going, at once.
    mutating func settle() {
        lift = liftTarget
        liftSpeed = 0
        read = settledRead
    }

    mutating func step(_ dt: CGFloat) {
        Glide.spring(&lift, &liftSpeed, to: liftTarget, response: Self.liftResponse, over: dt)
        if abs(lift - liftTarget) < 0.002, abs(liftSpeed) < 0.02 {
            lift = liftTarget
            liftSpeed = 0
        }
        let ease = 1 - exp(-dt / Self.readTime)
        var next: [Int: CGFloat] = [:]
        for index in Set(read.keys).union(current.map { [$0] } ?? []) {
            let target: CGFloat = index == current ? 1 : 0
            var value = read[index] ?? 0
            value += (target - value) * ease
            if abs(target - value) < 0.01 { value = target }
            if value > 0 { next[index] = value }
        }
        read = next
    }
}
