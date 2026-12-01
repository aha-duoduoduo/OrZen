import AppKit

/// Runs work once the frame now being made has been committed: what a click changes on screen goes
/// out first, and what can wait (the window's title, saving, hiding what is already out of sight)
/// runs in the next frame. Neither the main queue nor the loop going to sleep is late enough: on
/// macOS 27 the frame is committed in a pass of its own, by the system's update cycle, after the
/// main queue has run. The display's second frame from now is; work done in a frame's own pass,
/// as the display calls it, is committed with that frame, and the next one is late enough.
@MainActor
enum AfterFrame {
    private static var waiting: [(frames: Int, work: @MainActor () -> Void)] = []
    private static var link: CADisplayLink?
    private static let ticker = Ticker()

    static func run(frames: Int = 2, _ work: @escaping @MainActor () -> Void) {
        waiting.append((frames, work))
        guard link == nil else { return }
        // The window's own screen: one at 120 Hz beside one at 60 counts its frames apart.
        let window = NSApp.mainWindow ?? NSApp.windows.first { $0.isVisible }
        guard let screen = window?.screen ?? NSScreen.main ?? NSScreen.screens.first else {
            DispatchQueue.main.async { flush() }
            return
        }
        let link = screen.displayLink(target: ticker, selector: #selector(Ticker.tick))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    fileprivate static func tick() {
        var due: [@MainActor () -> Void] = []
        waiting = waiting.compactMap { entry in
            guard entry.frames > 1 else {
                due.append(entry.work)
                return nil
            }
            return (entry.frames - 1, entry.work)
        }
        if waiting.isEmpty {
            link?.invalidate()
            link = nil
        }
        for work in due { work() }
    }

    /// With no screen there is no frame to wait for.
    private static func flush() {
        let due = waiting.map(\.work)
        waiting = []
        for work in due { work() }
    }
}

private final class Ticker: NSObject {
    @MainActor @objc func tick() { AfterFrame.tick() }
}
