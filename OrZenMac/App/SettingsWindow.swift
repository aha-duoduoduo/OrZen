import AppKit

/// The settings window, over the main window (2026-11-27: it went full screen, and the system tiled
/// it beside the main window). A child of the main window: it stays above it when the main window
/// is clicked, goes behind another app's windows with it, and opens in the main window's
/// full-screen space rather than in a space of its own.
///
/// Its size is fixed, as the system's own apps' settings are: dragged to the screen's edge, every
/// window whose size can change went to half the screen, whatever else it said (a panel, a floating
/// window, one that never goes full screen, one whose width alone was fixed), and one whose size
/// could not only moved. So it does not zoom or go full screen either.
///
/// On the main window's frosted ground: the desktop behind it blurred and darkened, the sections on
/// a panel as the sidebar is. An empty toolbar makes the title bar as tall as the main window's, so
/// the corners and the buttons match.
@MainActor
final class SettingsWindowController: NSWindowController, NSWindowDelegate {
    init() {
        let window = SettingsWindow(contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700),
                              styleMask: [.titled, .closable, .fullSizeContentView], backing: .buffered, defer: false)
        window.title = String(localized: "设置")
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.toolbarStyle = .unified
        window.toolbar = NSToolbar(identifier: "OrZen.settings")
        window.isOpaque = false
        window.backgroundColor = .clear
        window.isReleasedWhenClosed = false
        window.isMovableByWindowBackground = true
        window.collectionBehavior = [.auxiliary, .fullScreenAuxiliary]
        super.init(window: window)
        window.delegate = self
    }

    required init?(coder: NSCoder) { fatalError() }

    /// Opens it in the middle of `parent` with `content`, or brings it forward when it is open.
    func show(over parent: NSWindow, content: () -> NSViewController) {
        guard let window else { return }
        if !window.isVisible {
            window.contentViewController = content()
            let area = parent.screen?.visibleFrame ?? parent.frame
            let size = window.frame.size
            window.setFrameOrigin(NSPoint(x: min(max(parent.frame.midX - size.width / 2, area.minX), area.maxX - size.width),
                                          y: min(max(parent.frame.midY - size.height / 2, area.minY), area.maxY - size.height)))
        }
        if window.parent !== parent {
            window.parent?.removeChildWindow(window)
            parent.addChildWindow(window, ordered: .above)
        }
        window.makeKeyAndOrderFront(nil)
    }

    func windowDidMove(_ notification: Notification) {
        (window as? SettingsWindow)?.moved()
    }

    /// Closed, it no longer goes where the main window goes.
    func windowWillClose(_ notification: Notification) {
        if let window { window.parent?.removeChildWindow(window) }
    }
}

/// Dragged, it is the main window's child no more until it is put down. As a child, AppKit kept
/// putting it back where it had been beside the main window while the system dragged it, and it
/// jumped back and forth (2026-12-04, macOS 27, the position read every millisecond through a
/// 312-point drag: 8 updates, 3 of them back; a window of its own, 19 and none). A drag by its
/// background comes here at the button's press, and `windowWillMove` never comes. Dragging the
/// main window carries it along as before.
final class SettingsWindow: NSWindow {
    private weak var heldBy: NSWindow?
    private var holding: DispatchWorkItem?

    override func performDrag(with event: NSEvent) {
        if let parent {
            parent.removeChildWindow(self)
            heldBy = parent
        }
        super.performDrag(with: event)
    }

    override func sendEvent(_ event: NSEvent) {
        super.sendEvent(event)
        if event.type == .leftMouseUp, heldBy != nil { holdAgainSoon() }
    }

    func moved() {
        if heldBy != nil, NSEvent.pressedMouseButtons & 1 == 0 { holdAgainSoon() }
    }

    /// A child goes where AppKit has it, and the window server is still carrying the window some
    /// 20 to 50 ms after the button is up, AppKit hearing of it later still: held again at the
    /// release, or when AppKit's place first matched the server's, it went back towards where the
    /// drag began. So it waits for the moves to stop.
    private func holdAgainSoon() {
        holding?.cancel()
        let hold = DispatchWorkItem { [weak self] in
            guard let self, let heldBy = self.heldBy else { return }
            self.heldBy = nil
            if self.parent == nil, self.isVisible { heldBy.addChildWindow(self, ordered: .above) }
        }
        holding = hold
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2, execute: hold)
    }
}
