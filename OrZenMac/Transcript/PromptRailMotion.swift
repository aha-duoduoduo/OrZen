import CoreGraphics
import Foundation

struct PromptRailMotion {
    private(set) var swell: CGFloat = 0
    private(set) var lift: CGFloat = 0
    private(set) var read: [Int: CGFloat] = [:]
    private var liftTarget: CGFloat = 0, liftSpeed: CGFloat = 0
    private var current: Int?

    private static let liftResponse: CGFloat = 0.22
    private static let readTime: CGFloat = 0.035

    var isResting: Bool { lift == liftTarget && liftSpeed == 0 && read == settledRead }

    private var settledRead: [Int: CGFloat] { current.map { [$0: 1] } ?? [:] }

    mutating func point(at y: CGFloat) {
        swell = y
        liftTarget = 1
    }

    mutating func leave() { liftTarget = 0 }

    mutating func read(_ index: Int?) { current = index }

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
