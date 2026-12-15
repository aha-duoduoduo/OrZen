import QuartzCore
#if os(macOS)
import AppKit
typealias GlideView = NSView
#else
import UIKit
typealias GlideView = UIView
#endif

extension CADisplayLink {
    #if os(macOS)
    /// Every frame of the screen a view is on. The screen's, not the view's: a view's stops while
    /// other windows cover its own, also a clear one the person looks through, and the text then
    /// stood and leaped (macOS 27, 2026-12-14).
    @MainActor static func onScreen(of view: NSView, target: Any, selector: Selector) -> CADisplayLink {
        let link = (view.window?.screen ?? .main)?.displayLink(target: target, selector: selector) ?? view.displayLink(target: target, selector: selector)
        #if ORZEN_TEST_HOOKS
        // Another rate than the screen's, to see that what moves goes as fast at any (`scripts/scale-check.sh`).
        let rate = Float(UserDefaults.standard.integer(forKey: "OrZenFrameRate"))
        if rate > 0 { link.preferredFrameRateRange = CAFrameRateRange(minimum: rate, maximum: rate, preferred: rate) }
        #endif
        return link
    }
    #else
    @MainActor static func onScreen(of view: UIView, target: Any, selector: Selector) -> CADisplayLink {
        CADisplayLink(target: target, selector: selector).atFullRate()
    }

    /// Called at every frame a 120 Hz display shows: left to itself the system runs a link at 60, and
    /// what moves the whole screen then moves in visible steps. Saving power, or hot, it is 60 all the
    /// same, so nothing counts on it.
    func atFullRate() -> CADisplayLink {
        preferredFrameRateRange = CAFrameRateRange(minimum: 80, maximum: 120, preferred: 120)
        return self
    }
    #endif
}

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
    var response: CGFloat
    /// The longest a frame is counted for: one that took longer is made up for by the next few.
    private let longestStep: CGFloat
    private var link: CADisplayLink?
    private let step: () -> Void

    init(_ value: CGFloat, response: CGFloat = 0.3, longestStep: CGFloat = 1.0 / 30, step: @escaping () -> Void) {
        self.value = value
        self.response = response
        self.longestStep = longestStep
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
        let link = CADisplayLink.onScreen(of: view, target: self, selector: #selector(frame(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    /// A critically damped spring, stepped exactly over the frame's time.
    @objc private func frame(_ link: CADisplayLink) {
        let dt = CGFloat(min(longestStep, max(0, link.targetTimestamp - last)))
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
