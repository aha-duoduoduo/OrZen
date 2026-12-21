#if ORZEN_TEST_HOOKS
import AppKit

/// `-OrZenUseProbe <file> -OrZenUseRounds <n>`: the app goes through its conversations by itself as someone reading
/// does, the pointer resting on a row, over the text and its marks, scrolling, then on to the next
/// one before what moves has come to rest, `n` conversations twice over; resting after each half, it
/// writes `<file>.1` and `<file>.2`. `scripts/mac-memory-check.sh` then counts what stayed in memory.
///
/// The pointer's events are handed to the tracking areas the way AppKit does (macOS 27.2), from an
/// event the app is sent: the areas only work in the key window, and a check neither brings the app
/// forward nor moves the user's pointer. The areas pass on entering and leaving from any window, a
/// move only from the key one, so a move goes to the area's owner itself.
@MainActor
enum UseProbe {
    private static let pointer: Int16 = 4127

    static func startIfRequested(_ app: AppModel, _ window: MainWindowController) {
        guard let file = UserDefaults.standard.string(forKey: "OrZenUseProbe") else { return }
        let rounds = UserDefaults.standard.integer(forKey: "OrZenUseRounds")
        NSEvent.addLocalMonitorForEvents(matching: .applicationDefined) { [weak window] event in
            guard event.subtype.rawValue == pointer, let content = window?.window?.contentView else { return event }
            hand(event.data1, at: event.data2, to: content)
            return nil
        }
        // Out of sight, the system would slow its clock to a conversation every five seconds.
        let awake = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "UseProbe")
        Task {
            defer { ProcessInfo.processInfo.endActivity(awake) }
            try? await Task.sleep(for: .seconds(6))
            for half in 1...2 {
                await run(rounds, app, window)
                try? await Task.sleep(for: .seconds(4))
                FileManager.default.createFile(atPath: "\(file).\(half)", contents: nil)
                try? await Task.sleep(for: .seconds(20))
            }
        }
    }

    private static func run(_ rounds: Int, _ app: AppModel, _ window: MainWindowController) async {
        let all = app.hosts.flatMap { host in
            host.conversations.values.filter { $0.parentId == nil }.map { Selection.conversation(host: host.id, id: $0.id) }
        }
        guard !all.isEmpty else { return }
        for round in 0..<rounds {
            let next = all[round % all.count]
            window.ui.hovered = next
            try? await Task.sleep(for: .seconds(0.2))
            app.selection = next
            try? await Task.sleep(for: .seconds(0.5))
            for step in 0..<40 {
                post(step == 0 ? 0 : step == 39 ? 2 : 1, step)
                scroll(step < 20 ? 40 : -30, in: window)
                try? await Task.sleep(for: .seconds(0.016))
            }
            post(0, 0)
            post(1, 20)
            try? await Task.sleep(for: .seconds(0.05))
        }
    }

    private static func post(_ kind: Int, _ step: Int) {
        guard let event = NSEvent.otherEvent(with: .applicationDefined, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: 0, context: nil, subtype: pointer, data1: kind, data2: step) else { return }
        NSApp.postEvent(event, atStart: false)
    }

    private static func scroll(_ pixels: Int32, in window: MainWindowController) {
        guard let view = window.window?.contentView.flatMap({ transcripts(in: $0).first }),
              let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: pixels, wheel2: 0, wheel3: 0).flatMap(NSEvent.init(cgEvent:)) else { return }
        view.scrollWheel(with: event)
    }

    private static func transcripts(in view: NSView) -> [TranscriptScrollView] {
        if let found = view as? TranscriptScrollView { return found.isHiddenOrHasHiddenAncestor ? [] : [found] }
        return view.subviews.flatMap(transcripts)
    }

    private static func hand(_ kind: Int, at step: Int, to content: NSView) {
        guard let scroll = transcripts(in: content).first, let window = scroll.window else { return }
        let table = scroll.documentView
        let views = [table, scroll.subviews.first { $0 is PromptRail }].compactMap { $0 }
        for view in views {
            let seen = view.visibleRect
            let point = view.convert(NSPoint(x: seen.midX, y: seen.minY + seen.height * CGFloat(step + 1) / 42), to: nil)
            for area in view.trackingAreas where area.options.contains(.mouseMoved) {
                let moved = NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                               windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)
                let hears = kind == 1 ? area.owner as? NSObject : area
                _ = hears?.perform(NSSelectorFromString(["_dispatchMouseEntered:", "mouseMoved:", "_dispatchMouseExited:"][kind]), with: moved)
            }
        }
    }
}
#endif
