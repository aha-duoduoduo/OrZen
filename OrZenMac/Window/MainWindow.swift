import AppKit

/// The main window. Its content runs under the title bar, and AppKit hands a click there to the view
/// under it (the conversation's scroll view, the sidebar's glass), never to the title bar's view, so a
/// double click did nothing (macOS 27, 2026-12-05). Passed on to that view, it still did nothing. So
/// the window does itself what the system's setting for a double-clicked title bar says, where the
/// top row has nothing to press. A drag there moves the window as before.
final class MainWindow: NSWindow {
    var isBlankTop: ((NSPoint) -> Bool)?

    override func sendEvent(_ event: NSEvent) {
        if event.type == .leftMouseDown, event.clickCount == 2, !styleMask.contains(.fullScreen),
           isBlankTop?(event.locationInWindow) == true {
            doubleClickedTitleBar()
            return
        }
        super.sendEvent(event)
    }

    private func doubleClickedTitleBar() {
        switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
        case "Minimize": performMiniaturize(nil)
        case "None": break
        default: performZoom(nil)
        }
    }
}
