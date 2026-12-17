import QuartzCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

@MainActor
final class StreamFade: NSObject {
    private let pacer: StreamPacer
    private let words = WordFade()
    private var link: CADisplayLink?
    private var partial: Set<String> = []
    private var lift: CGFloat = 0
    weak var view: GlideView?
    var draw: ((Set<String>, CFTimeInterval) -> Void)?
    var onFoot: (() -> Void)?
    var onLate: (() -> Void)?

    init(_ pacer: StreamPacer) { self.pacer = pacer }

    func reset() {
        words.reset()
        partial = []
        stop()
    }

    func take(_ path: AnswerPath?) {
        pacer.laid(path)
        lift = pacer.lift
        guard let path = pacer.path, let place = pacer.place else {
            words.reset()
            finish(at: CACurrentMediaTime())
            return
        }
        words.take(path, shownTo: place)
        resume()
    }

    func resume() {
        guard link == nil, let view, pacer.isGoing || !words.isEmpty else { return }
        pacer.resume(at: CACurrentMediaTime())
        link = CADisplayLink.onScreen(of: view, target: self, selector: #selector(frame))
        link?.add(to: .main, forMode: .common)
    }

    func shown(_ id: String, at now: CFTimeInterval = CACurrentMediaTime()) -> ArrivingWords? {
        let shown = words.words(id, at: now)
        if shown != nil { partial.insert(id) }
        return shown
    }

    @objc private func frame(_ link: CADisplayLink) {
        let now = link.targetTimestamp
        guard pacer.advance(to: now) else {
            stop()
            onLate?()
            return
        }
        if let place = pacer.place { words.light(to: place, at: Self.still ? now - WordFade.duration : now) }
        let rows = words.rows
        if !rows.isEmpty { draw?(rows, now) }
        words.prune(at: now)
        finish(at: now)
        if pacer.lift != lift {
            lift = pacer.lift
            onFoot?()
        }
        if words.isEmpty, !pacer.isGoing { stop() }
    }

    private func finish(at now: CFTimeInterval) {
        let done = partial.filter { words.words($0, at: now) == nil }
        guard !done.isEmpty else { return }
        partial.subtract(done)
        draw?(done, now)
    }

    private static var still: Bool {
        #if os(macOS)
        NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        #else
        UIAccessibility.isReduceMotionEnabled
        #endif
    }

    #if ORZEN_TEST_HOOKS
    func hidden(at now: CFTimeInterval) -> Double { words.hidden(at: now) }
    #endif

    private func stop() {
        link?.invalidate()
        link = nil
    }
}
