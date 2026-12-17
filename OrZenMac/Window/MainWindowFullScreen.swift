import AppKit

extension MainWindowController {

    func customWindowsToEnterFullScreen(for window: NSWindow) -> [NSWindow]? { [window] }
    func customWindowsToExitFullScreen(for window: NSWindow) -> [NSWindow]? { [window] }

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
        guard let screen = window.screen ?? NSScreen.main else { return }
        ground.roundCorners(to: 0, from: windowedCorner, duration: duration)
        NSAnimationContext.runAnimationGroup { context in
            context.duration = duration
            context.timingFunction = Theme.transitionTiming
            window.animator().setFrame(screen.frame, display: false)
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

    func windowDidChangeScreen(_ notification: Notification) {
        if !changingFullScreen { ground.prepare() }
    }

    private func watchTitlebar() {
        stopWatchingTitlebar()
        guard let titlebar else { return }
        titlebarTop = titlebar.convert(titlebar.bounds, to: nil).minY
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

    private var titlebar: NSView? { window?.standardWindowButton(.closeButton)?.superview }

    private var fullScreenTitlebar: NSWindow? {
        guard let holder = titlebar?.window, holder !== window else { return nil }
        return holder
    }
}
