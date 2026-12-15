import QuartzCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

/// An arriving answer on the display's clock, for both apps: each frame the place it shows up to
/// goes on (`StreamPacer`), its words there come in (`WordFade`), drawn by each app its own way,
/// and the foot followed moves with it, all in the one frame. With “reduce motion” on the words
/// show as they come, without fading.
@MainActor
final class StreamFade: NSObject {
    private let pacer: StreamPacer
    private let words = WordFade()
    private var link: CADisplayLink?
    /// Rows drawn with words not in full, to be drawn in full once none is left.
    private var partial: Set<String> = []
    private var lift: CGFloat = 0
    /// Whose screen's frames it goes by.
    weak var view: GlideView?
    /// Draws these rows' words again, as far as they are on screen.
    var draw: ((Set<String>, CFTimeInterval) -> Void)?
    /// The foot followed moved (`StreamPacer.lift`).
    var onFoot: (() -> Void)?
    /// What is on its way is to show at once.
    var onLate: (() -> Void)?

    init(_ pacer: StreamPacer) { self.pacer = pacer }

    /// Another conversation: nothing of it fades.
    func reset() {
        words.reset()
        partial = []
        stop()
    }

    /// A build about to show, before its views take the rows, so their first frame has the words
    /// to come left out.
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

    /// More of the answer came: frames are wanted again.
    func resume() {
        guard link == nil, let view, pacer.isGoing || !words.isEmpty else { return }
        pacer.resume(at: CACurrentMediaTime())
        link = CADisplayLink.onScreen(of: view, target: self, selector: #selector(frame))
        link?.add(to: .main, forMode: .common)
    }

    /// How a row's words show now, for its view: nil when all of it shows.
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

    /// Rows with nothing left to come draw as any other.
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
