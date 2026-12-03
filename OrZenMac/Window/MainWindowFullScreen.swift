import AppKit

extension MainWindowController {
    // MARK: Full screen

    // In full screen the toolbar is hidden, so what slides down with the menu bar is only the
    // title bar with the window's buttons, over the top row. The system's own transition fades
    // between pictures of the window, without the frosted ground; the window resizes itself
    // instead, laid out at every step: the buttons fade, the corners round or square off with
    // the frame, and the ground stands in for the full-screen space while it is black.
    func customWindowsToEnterFullScreen(for window: NSWindow) -> [NSWindow]? { [window] }
    func customWindowsToExitFullScreen(for window: NSWindow) -> [NSWindow]? { [window] }

    /// The buttons fade first; the toolbar goes once they are gone, before it can be moved to
    /// the full-screen title bar.
    func windowWillEnterFullScreen(_ notification: Notification) {
        rememberWindowedCorner()
        changingFullScreen = true
        ground.holdStandIn()
        ground.roundCorners(to: windowedCorner)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = Theme.quickDuration
            titlebar?.animator().alphaValue = 0
        } completionHandler: { [weak self] in
            MainActor.assumeIsolated { self?.window?.toolbar?.isVisible = false }
        }
    }

    func window(_ window: NSWindow, startCustomAnimationToEnterFullScreenWithDuration duration: TimeInterval) {
        windowedFrame = window.frame
        // The window is already on its full-screen space here and may not report a screen.
        guard let screen = window.screen ?? NSScreen.main else { return }
        ground.roundCorners(to: 0, from: windowedCorner, duration: duration)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = duration
            context.timingFunction = Theme.transitionTiming
            // The changed views draw with the next frame. A synchronous display here makes
            // AppKit redraw the glass and the whole view tree during every step of the resize.
            window.animator().setFrame(screen.frame, display: false)
            // Into the buttons' place, as they are gone.
            topBar.animator().leading = TopBar.leading(windowButtons: false)
            topBar.animator().trailingInset = TopBar.trailing(windowButtons: false)
            sidebarController?.setWindowButtons(false, animated: true)
        }
    }

    /// The title bar is hidden by the system now, until it slides down with the menu bar.
    func windowDidEnterFullScreen(_ notification: Notification) {
        changingFullScreen = false
        AfterFrame.run { [weak self] in self?.ground.prepare() }
        titlebar?.alphaValue = 1
        watchTitlebar()
        ground.endCorners()
    }

    /// The title bar the system shows at the top of the screen as the window leaves goes at
    /// once, so it does not stay behind while the window shrinks.
    func windowWillExitFullScreen(_ notification: Notification) {
        changingFullScreen = true
        stopWatchingTitlebar()
        ground.roundCorners(to: 0)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.1
            fullScreenTitlebar?.animator().alphaValue = 0
        }
    }

    func window(_ window: NSWindow, startCustomAnimationToExitFullScreenWithDuration duration: TimeInterval) {
        guard let frame = windowedFrame else { return }
        ground.roundCorners(to: windowedCorner, from: 0, duration: duration)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = duration
            context.timingFunction = Theme.transitionTiming
            window.animator().setFrame(frame, display: false)
            // Back from under the title bar, if it was down as the window left full screen (the
            // green button is on it): the sidebar's top too, or it stayed hidden (2026-11-30).
            topBar.animator().alphaValue = 1
            sidebarController?.titlebarDown(false)
            titlebar?.animator().alphaValue = 0
            // Aside before the buttons fade back in.
            topBar.animator().leading = TopBar.leading(windowButtons: true)
            topBar.animator().trailingInset = TopBar.trailing(windowButtons: true)
            sidebarController?.setWindowButtons(true, animated: true)
        }
    }

    /// The toolbar and the buttons come back; the system rounds the window's corners again a
    /// moment later, so the ground keeps its own until then.
    func windowDidExitFullScreen(_ notification: Notification) {
        changingFullScreen = false
        AfterFrame.run { [weak self] in self?.ground.prepare() }
        window?.toolbar?.isVisible = true
        rememberWindowedCorner()
        sidebarController?.refreshCorners()
        NSAnimationContext.runAnimationGroup { context in
            context.duration = Theme.quickDuration
            titlebar?.animator().alphaValue = 1
            topBar.animator().alphaValue = 1
            sidebarController?.titlebarDown(false)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self, self.window?.styleMask.contains(.fullScreen) == false else { return }
            self.ground.endCorners()
        }
        ground.releaseStandIn()
    }

    func windowDidFailToEnterFullScreen(_ window: NSWindow) {
        changingFullScreen = false
        topBar.leading = TopBar.leading(windowButtons: true)
        topBar.trailingInset = TopBar.trailing(windowButtons: true)
        sidebarController?.setWindowButtons(true, animated: false)
        window.toolbar?.isVisible = true
        titlebar?.alphaValue = 1
        ground.endCorners()
        ground.releaseStandIn()
    }

    func windowDidFailToExitFullScreen(_ window: NSWindow) {
        changingFullScreen = false
        topBar.leading = TopBar.leading(windowButtons: false)
        topBar.trailingInset = TopBar.trailing(windowButtons: false)
        sidebarController?.setWindowButtons(false, animated: false)
        titlebar?.alphaValue = 1
        ground.endCorners()
        fullScreenTitlebar?.alphaValue = 1
        watchTitlebar()
    }

    /// Asking for the desktop picture waits on the window server, which is busy the whole
    /// transition; the stand-in already holds it then, and it is read once the change ends.
    func windowDidChangeScreen(_ notification: Notification) {
        if !changingFullScreen { ground.prepare() }
    }

    /// In full screen the title bar that slides down with the menu bar covers the top row, so the
    /// row fades while it is down. The system tells nothing of it; the sign is the title bar itself,
    /// which slides down inside the window holding it in full screen as the menu bar comes, and
    /// back up as it goes.
    private func watchTitlebar() {
        stopWatchingTitlebar()
        guard let titlebar else { return }
        titlebarTop = titlebar.convert(titlebar.bounds, to: nil).minY
        // The view that moves is the title bar's or the one holding it, as the system has it.
        titlebarWatch = [titlebar, titlebar.superview].compactMap { $0 }.map { view in
            view.postsFrameChangedNotifications = true
            return NotificationCenter.default.addObserver(forName: NSView.frameDidChangeNotification, object: view, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.followTitlebarReveal() }
            }
        }
    }

    private func stopWatchingTitlebar() {
        titlebarWatch.forEach(NotificationCenter.default.removeObserver)
        titlebarWatch = []
        titlebarTop = nil
        titlebarComing = false
    }

    /// Lower than it was, the title bar is coming down; higher, going back. The row follows at
    /// the first step either way, not at every one.
    private func followTitlebarReveal() {
        // Out of full screen without being told, as when going there was given up halfway (another
        // app brought forward meanwhile): the rows come back, and the watch ends.
        guard window?.styleMask.contains(.fullScreen) == true else {
            stopWatchingTitlebar()
            topBar.alphaValue = 1
            sidebarController?.titlebarDown(false)
            sidebarController?.setWindowButtons(true, animated: false)
            return
        }
        guard let titlebar, let previous = titlebarTop else { return }
        let top = titlebar.convert(titlebar.bounds, to: nil).minY
        titlebarTop = top
        let down = top < previous
        guard top != previous, down != titlebarComing else { return }
        titlebarComing = down
        NSAnimationContext.runAnimationGroup { context in
            context.duration = Theme.quickDuration
            topBar.animator().alphaValue = down ? 0 : 1
            sidebarController?.titlebarDown(down)
        }
    }

    func rememberWindowedCorner() {
        guard !changingFullScreen, let window, !window.styleMask.contains(.fullScreen),
              let radius = window.windowFrameCornerRadius else { return }
        windowedCorner = radius
    }

    var sidebarController: SidebarController? { sidebar.viewController as? SidebarController }

    /// The title bar's view, holding the window's buttons and the toolbar.
    private var titlebar: NSView? { window?.standardWindowButton(.closeButton)?.superview }

    /// The system's window that holds the title bar in full screen and slides down with the menu
    /// bar: the one the window's buttons are in then.
    private var fullScreenTitlebar: NSWindow? {
        guard let holder = titlebar?.window, holder !== window else { return nil }
        return holder
    }
}


extension NSWindow {
    /// The system gives the content root the window's shape. On macOS 26 the bottom edge of the
    /// safe area can be inset for the same corner, clear of the titlebar controls.
    var windowFrameCornerRadius: CGFloat? {
        guard let contentView else { return nil }
        if #available(macOS 27.0, *), let radius = contentView.effectiveCornerRadii?.bottomLeft, radius > 0 {
            return radius
        }
        let adapted = contentView.edgeInsets(for: .safeArea(cornerAdaptation: .vertical))
        let ordinary = contentView.edgeInsets(for: .safeArea(cornerAdaptation: nil))
        let radius = adapted.bottom - ordinary.bottom
        return radius > 0 ? radius : nil
    }
}
