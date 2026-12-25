#if ORZEN_TEST_HOOKS
import AppKit

/// `-OrZenHoverProbe <file>`: the pointer over the cards, played by the app itself (no real pointer,
/// which a check may not move): the cards put away, a small mark turning
/// (what anything moving in the window costs), the cards shown at rest, a pointer going up and down the
/// list in front, one sweeping over the edges of those behind, and at rest again. Writes when each part
/// ran, the frames the app was given and how long the main thread was held.
/// `scripts/mac-cards-hover.sh` puts the window server's own work beside it.
@MainActor
final class CardsHoverProbe: NSObject {
    private static var running: CardsHoverProbe?
    private let cards: CardStackController
    private let recorder = PassRecorder()
    private var frames: [Double] = []
    private var parts: [[String: Any]] = []
    private var over: PressView?
    private var file = URL(fileURLWithPath: "/")

    static func startIfRequested(cards: CardStackController) {
        guard running == nil, let file = UserDefaults.standard.string(forKey: "OrZenHoverProbe") else { return }
        let probe = CardsHoverProbe(cards)
        running = probe
        Task { await probe.run(URL(fileURLWithPath: file)) }
    }

    private init(_ cards: CardStackController) { self.cards = cards }

    private func run(_ file: URL) async {
        self.file = file
        let seconds = max(2, UserDefaults.standard.double(forKey: "OrZenHoverSeconds"))
        await pause(5)
        recorder.install()
        let link = cards.view.displayLink(target: self, selector: #selector(frame(_:)))
        link.add(to: .main, forMode: .common)
        let awake = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "HoverProbe")
        for round in 0..<max(1, UserDefaults.standard.integer(forKey: "OrZenHoverRounds")) {
            if cards.isShown { cards.toggle() }
            await part("收起", round, seconds) { _ in }
            let spin = CALayer()
            spin.frame = CGRect(x: 40, y: 200, width: 16, height: 16)
            spin.backgroundColor = NSColor.gray.cgColor
            spin.addTurn(period: 1, forKey: "turn")
            cards.view.layer?.addSublayer(spin)
            await part("一个小转针", round, seconds) { _ in }
            spin.removeFromSuperlayer()
            cards.showAgents()
            await part("打开不动", round, seconds) { _ in }
            let front = cards.slot(0)
            await part("在前面的卡片上移动", round, seconds) { [self] time in
                point(CGPoint(x: front.midX + 60 * sin(time * 3), y: front.midY + (front.height / 2 - 60) * sin(time * 2)))
            }
            await part("来回划过后面的卡片", round, seconds) { [self] time in
                point(CGPoint(x: front.midX, y: front.minY - 20 + 40 * sin(time * 2 * .pi / 0.6)))
            }
            point(nil)
            await part("移开以后", round, seconds) { _ in }
        }
        ProcessInfo.processInfo.endActivity(awake)
        link.invalidate()
        recorder.remove()
        let record: [String: Any] = ["parts": parts, "frames": frames, "passes": recorder.passes,
                                     "visible": cards.view.window?.occlusionState.contains(.visible) == true,
                                     "cards": cards.deck?.cards.count ?? 0,
                                     "size": [cards.view.bounds.width, cards.view.bounds.height, cards.slot(0).width, cards.slot(0).height]]
        try? JSONSerialization.data(withJSONObject: record).write(to: file)
    }

    private func part(_ name: String, _ round: Int, _ seconds: Double, step: (Double) -> Void) async {
        await pause(1.2)
        try? name.write(to: file.appendingPathExtension("part"), atomically: true, encoding: .utf8)
        let start = CACurrentMediaTime(), wall = Date().timeIntervalSince1970
        while CACurrentMediaTime() - start < seconds {
            step(CACurrentMediaTime() - start)
            await pause(1.0 / 60)
        }
        parts.append(["name": name, "round": round, "start": start, "end": CACurrentMediaTime(), "wall": wall])
    }

    private func point(_ point: CGPoint?) {
        cards.hover(at: point)
        var hit = point.flatMap { cards.view.hitTest(cards.view.convert($0, to: cards.view.superview)) }
        while let view = hit, !(view is PressView) { hit = view.superview }
        let next = hit as? PressView
        guard next !== over, let window = cards.view.window else { return }
        func event(_ type: NSEvent.EventType) -> NSEvent? {
            NSEvent.enterExitEvent(with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                   windowNumber: window.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil)
        }
        if let over, let left = event(.mouseExited) { over.mouseExited(with: left) }
        if let next, let entered = event(.mouseEntered) { next.mouseEntered(with: entered) }
        over = next
    }

    @objc private func frame(_ link: CADisplayLink) { frames.append(link.timestamp) }
    private func pause(_ seconds: Double) async { try? await Task.sleep(for: .seconds(seconds)) }
}
#endif
