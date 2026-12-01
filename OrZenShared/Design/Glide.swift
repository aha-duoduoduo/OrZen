import QuartzCore
#if os(macOS)
import AppKit
typealias GlideView = NSView
#else
import UIKit
typealias GlideView = UIView
#endif

/// A length that follows where it is told to go, a frame at a time on the display's clock, as a
/// spring that comes to rest without bouncing, telling its owner at each step. The space above a
/// short conversation's rows: changed frame by frame it moves the rows as one, so none passes over
/// another, which sliding each row to its new place would; and a target moving again and again
/// (the answer arriving line after line) is followed at the speed already reached, never
/// restarting from a standstill or with a leap, as an animation run anew each time would. The
/// phone's transcript follows its foot with it too.
@MainActor
final class Glide: NSObject {
    private(set) var value: CGFloat
    private var target: CGFloat = 0
    private var velocity: CGFloat = 0
    private var last: CFTimeInterval = 0
    /// About how long it takes to come to rest.
    private let response: CGFloat
    private var link: CADisplayLink?
    private let step: () -> Void

    init(_ value: CGFloat, response: CGFloat = 0.3, step: @escaping () -> Void) {
        self.value = value
        self.response = response
        self.step = step
    }

    var isMoving: Bool { link != nil }

    /// There at once, any move on the way stopped; `quietly` leaves telling to the caller.
    func set(_ value: CGFloat, quietly: Bool = false) {
        stop()
        velocity = 0
        guard value != self.value else { return }
        self.value = value
        if !quietly { step() }
    }

    /// Out of a window, or hidden, there is nothing to step for: there at once. A transcript out of
    /// sight that kept a move on its way would finish it when shown again.
    func follow(_ target: CGFloat, in view: GlideView) {
        #if os(macOS)
        let hidden = view.isHiddenOrHasHiddenAncestor
        #else
        let hidden = view.isHidden
        #endif
        guard view.window != nil, !hidden else { return set(target) }
        self.target = target
        guard link == nil else { return }
        last = CACurrentMediaTime()
        #if os(macOS)
        let link = view.displayLink(target: self, selector: #selector(frame(_:)))
        #else
        let link = CADisplayLink(target: self, selector: #selector(frame(_:)))
        #endif
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    /// A critically damped spring, stepped exactly over the frame's time.
    @objc private func frame(_ link: CADisplayLink) {
        let dt = CGFloat(min(1.0 / 30, max(0, link.targetTimestamp - last)))
        last = link.targetTimestamp
        Self.spring(&value, &velocity, to: target, response: response, over: dt)
        if abs(value - target) < 0.25, abs(velocity) < 2 {
            value = target
            velocity = 0
            stop()
        }
        step()
    }

    /// One step of a critically damped spring, exactly over `dt`; `response` is about how long it
    /// takes to come to rest.
    nonisolated static func spring(_ value: inout CGFloat, _ velocity: inout CGFloat, to target: CGFloat,
                                   response: CGFloat, over dt: CGFloat) {
        let omega = 2 * .pi / response
        let offset = value - target
        let decay = exp(-omega * dt)
        let next = (offset + (velocity + omega * offset) * dt) * decay
        velocity = (velocity - omega * (velocity + omega * offset) * dt) * decay
        value = target + next
    }

    /// What it measures moved by `delta` under it: the place on its way moves with it, at the
    /// speed it has.
    func shift(by delta: CGFloat) {
        value += delta
        target += delta
    }

    private func stop() {
        link?.invalidate()
        link = nil
    }
}
