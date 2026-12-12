import AppKit
import os
import QuartzCore

/// `-OrZenMotionProbe <file>`: the app resizes its window, hides and shows the sidebar, and
/// switches conversations by itself, records how long the main thread was busy in each run loop
/// pass and when frames arrived, appends that to the file as one JSON line, and quits.
/// `scripts/mac-motion.sh` runs it on several apps and compares them; the window shell samples
/// use this same file.
@MainActor
final class MotionProbe: NSObject {
    typealias Action = @MainActor () -> Void

    private static var running: MotionProbe?
    /// Each phase and each switch as an interval, for slicing a Time Profiler recording.
    private static let signposter = OSSignposter(subsystem: Identity.bundleID + ".motion", category: .pointsOfInterest)

    /// Notes when something happened, as the transcript reaching its top, while a probe runs.
    static func mark(_ name: String) {
        guard let running, running.phases[name] == nil else { return }
        let now = CACurrentMediaTime()
        running.phases[name] = [now, now]
    }

    /// `switches` is read once the app has settled; each comes with what a pointer resting on its
    /// row does, run 0.2 s before it and not measured. `finish` puts back what the switches changed.
    static func startIfRequested(switches: @escaping @MainActor () -> [(hover: Action?, select: Action)], finish: @escaping Action = {}) {
        let arguments = ProcessInfo.processInfo.arguments
        guard running == nil, let flag = arguments.firstIndex(of: "-OrZenMotionProbe"), flag + 1 < arguments.count,
              let window = NSApp.windows.first(where: \.isVisible) else { return }
        let probe = MotionProbe(window: window, output: URL(fileURLWithPath: arguments[flag + 1]))
        running = probe
        Task { await probe.run(switches: switches, finish: finish) }
    }

    private let window: NSWindow
    private let output: URL
    private let recorder = PassRecorder()
    private var frames: [Double] = []
    private var phases: [String: [Double]] = [:]
    private var switchStarts: [Double] = []
    /// Shows the cards or puts them away, and where the conversation's text shows now, across.
    static var cards: (toggle: Action, place: @MainActor () -> Double)?
    private var cards: (toggle: Action, place: @MainActor () -> Double)? { Self.cards }
    private var places: [[Double]] = []
    private var perPass = 0
    private var visible = false
    private var fps = 60
    private var screenName = ""

    private init(window: NSWindow, output: URL) {
        self.window = window
        self.output = output
    }

    private func run(switches: @MainActor () -> [(hover: Action?, select: Action)], finish: Action) async {
        // `-OrZenMotionScreen <n>` picks a display, for when the main one shows a full-screen app.
        let arguments = ProcessInfo.processInfo.arguments
        let chosen = arguments.firstIndex(of: "-OrZenMotionScreen").flatMap { $0 + 1 < arguments.count ? Int(arguments[$0 + 1]) : nil }
        let screen = chosen.flatMap { NSScreen.screens.indices.contains($0) ? NSScreen.screens[$0] : nil } ?? window.screen
        let area = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        func place(width: CGFloat) {
            window.setFrame(NSRect(x: area.minX + 24, y: area.maxY - 24 - 820, width: width, height: 820), display: true)
        }
        let original = window.frame
        // `-OrZenMotionStay YES` leaves the window where it is, under the others, for a recording of it
        // alone (scripts/mac-cards-motion.sh): the frames noted here are then not all there were.
        if !UserDefaults.standard.bool(forKey: "OrZenMotionStay") {
            place(width: 1360)
            // A covered window gets no regular frames; this brings it forward without taking focus.
            window.orderFrontRegardless()
        }
        // `-OrZenMotionWait <s>` waits longer first, so a profiler can attach.
        let wait = arguments.firstIndex(of: "-OrZenMotionWait").flatMap { $0 + 1 < arguments.count ? Double(arguments[$0 + 1]) : nil } ?? 0
        await pause(2 + wait)
        visible = window.occlusionState.contains(.visible)
        fps = window.screen?.maximumFramesPerSecond ?? 60
        screenName = window.screen?.localizedName ?? ""
        recorder.install()
        let link = window.displayLink(target: self, selector: #selector(frame(_:)))
        link.add(to: .main, forMode: .common)

        // `-OrZenMotionCards <times>` only shows the cards and puts them away, that many times, once the
        // file beside the output ending in `.go` is there: the script is recording the window by then.
        if let times = arguments.firstIndex(of: "-OrZenMotionCards").flatMap({ $0 + 1 < arguments.count ? Int(arguments[$0 + 1]) : nil }), let cards {
            while !FileManager.default.fileExists(atPath: output.path + ".go") { await pause(0.1) }
            let sampler = Timer(timeInterval: 1.0 / 240, target: self, selector: #selector(notePlace), userInfo: nil, repeats: true)
            RunLoop.main.add(sampler, forMode: .common)
            await pause(0.5)
            for _ in 0..<(times * 2) {
                switchStarts.append(CACurrentMediaTime())
                cards.toggle()
                await pause(2.5)
            }
            sampler.invalidate()
            return end(original, link)
        }

        // `-OrZenMotionRecord <s>` only records, for that long, while a tool outside the app
        // (scripts/mac-scroll.swift) drives it.
        if let seconds = arguments.firstIndex(of: "-OrZenMotionRecord").flatMap({ $0 + 1 < arguments.count ? Double(arguments[$0 + 1]) : nil }) {
            let start = CACurrentMediaTime()
            await pause(seconds)
            phases["record"] = [start, CACurrentMediaTime()]
            return end(original, link)
        }

        // Two sweeps between 1060 and 1360 points wide, one step a frame, like dragging the edge.
        var start = CACurrentMediaTime()
        for step in 0..<180 {
            place(width: (1060 + 300 * (1 - cos(Double(step) / 90 * 2 * .pi)) / 2).rounded())
            await pause(1.0 / 60)
        }
        phases["resize"] = [start, CACurrentMediaTime()]
        await pause(0.5)

        if let split = Self.splitController(in: window) {
            start = CACurrentMediaTime()
            for pass in 0..<6 {
                let interval = Self.signposter.beginInterval("sidebar", "pass \(pass)")
                split.splitViewItems.first?.animator().isCollapsed.toggle()
                await pause(0.8)
                Self.signposter.endInterval("sidebar", interval)
            }
            phases["sidebar"] = [start, CACurrentMediaTime()]
        }

        let actions = switches()
        perPass = actions.count
        // `-OrZenMotionRest <s>`: how long the pointer rests on a conversation before the click
        // (0.2 s), shorter for a click that comes before what is built ahead is done.
        let rest = arguments.firstIndex(of: "-OrZenMotionRest").flatMap { $0 + 1 < arguments.count ? Double(arguments[$0 + 1]) : nil } ?? 0.2
        start = CACurrentMediaTime()
        for pass in 0..<3 {
            for action in actions {
                if let hover = action.hover {
                    hover()
                    await pause(rest)
                }
                switchStarts.append(CACurrentMediaTime())
                let interval = Self.signposter.beginInterval("switch", "pass \(pass)")
                action.select()
                await pause(0.35)
                Self.signposter.endInterval("switch", interval)
            }
        }
        phases["switch"] = [start, CACurrentMediaTime()]
        finish()
        end(original, link)
    }

    private func end(_ original: NSRect, _ link: CADisplayLink) {
        window.setFrame(original, display: false)
        link.invalidate()
        recorder.remove()
        write()
        NSApp.terminate(nil)
    }

    @objc private func notePlace() { if let cards { places.append([CACurrentMediaTime(), cards.place()]) } }
    @objc private func frame(_ link: CADisplayLink) { frames.append(link.timestamp) }

    private func pause(_ seconds: Double) async { try? await Task.sleep(for: .seconds(seconds)) }

    private func write() {
        let record: [String: Any] = [
            "app": ProcessInfo.processInfo.processName,
            "fps": fps,
            "screen": screenName,
            "visible": visible,
            "phases": phases,
            "switches": switchStarts,
            "perPass": perPass,
            "frames": frames,
            "passes": recorder.passes,
            "places": places,
        ]
        guard var line = try? JSONSerialization.data(withJSONObject: record) else { return }
        line.append(0x0A)
        if let handle = try? FileHandle(forWritingTo: output) {
            handle.seekToEndOfFile()
            handle.write(line)
            try? handle.close()
        } else {
            try? line.write(to: output)
        }
    }

    /// SwiftUI's `NavigationSplitView` is an `NSSplitViewController` too, somewhere inside.
    private static func splitController(in window: NSWindow) -> NSSplitViewController? {
        func inControllers(_ controller: NSViewController) -> NSSplitViewController? {
            if let split = controller as? NSSplitViewController { return split }
            return controller.children.lazy.compactMap(inControllers).first
        }
        func inViews(_ view: NSView) -> NSSplitViewController? {
            if let split = (view as? NSSplitView)?.delegate as? NSSplitViewController { return split }
            return view.subviews.lazy.compactMap(inViews).first
        }
        return window.contentViewController.flatMap(inControllers) ?? window.contentView.flatMap(inViews)
    }
}

/// The main thread's busy time in each run loop pass: from waking until it goes back to sleep,
/// after AppKit has laid out, drawn and committed the frame. Entries are [start, milliseconds].
/// Each pass is also a signpost interval, for slicing a Time Profiler recording by pass.
private final class PassRecorder {
    private(set) var passes: [[Double]] = []
    private var woke: Double = 0
    private var interval: OSSignpostIntervalState?
    private var observers: [CFRunLoopObserver] = []
    private static let signposter = OSSignposter(subsystem: Identity.bundleID + ".motion", category: .pointsOfInterest)

    func install() {
        let wake = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.afterWaiting.rawValue, true, CFIndex.min) { [unowned self] _, _ in
            woke = CACurrentMediaTime()
            interval = Self.signposter.beginInterval("pass")
        }
        let sleep = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, CFIndex.max) { [unowned self] _, _ in
            guard woke > 0 else { return }
            passes.append([woke, (CACurrentMediaTime() - woke) * 1000])
            woke = 0
            if let interval { Self.signposter.endInterval("pass", interval) }
            interval = nil
        }
        observers = [wake, sleep].compactMap { $0 }
        for observer in observers { CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes) }
    }

    func remove() {
        for observer in observers { CFRunLoopObserverInvalidate(observer) }
    }
}
