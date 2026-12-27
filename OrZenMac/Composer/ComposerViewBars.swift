import AppKit
import OrZenKit
import SwiftUI

extension ComposerView {

    func openEffort() {
        guard let efforts, bar == nil else { return }
        effortBar.open(levels: efforts, current: shownEffort)
        openBar(effortBar)
    }

    func openStrip() {
        guard bar == nil, host != nil else { return }
        strip.open(stripContent, width: bounds.width - 8)
        openBar(strip)
    }

    var stripContent: ModelStrip.Content {
        ModelStrip.Content(agents: host?.composerAgents ?? [], current: agentId, currentAgent: agent, chosen: modelId,
                           modes: agent?.permissionModes ?? [], mode: permissionId, folders: host?.id == LocalHost.key, place: stripPlace)
    }

    /// From the app and not from what the composer last drew, which follows a switch a moment later.
    var stripPlace: ModelStrip.Place {
        let current = app.current
        let host = current?.host ?? app.host(app.draft.host)
        return ModelStrip.Place(host: host?.id, conversation: current?.id, draft: app.draftsBegun, agent: current?.conversation?.agent ?? host.flatMap { app.draftAgent(on: $0)?.id })
    }

    private func openBar(_ view: NSView) {
        bar = view
        view.isHidden = false
        window?.makeFirstResponder(view)
        outsideClicks = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
            guard let self, let bar = self.bar, event.window == self.window else { return event }
            if !bar.bounds.contains(bar.convert(event.locationInWindow, from: nil)) { self.closeBar() }
            return event
        }
        morphNext = true
        needsLayout = true
        reportHeight()
        // Faded out under the bar, the text is put away, so its bar of a pointer does not show
        // through over the bar's buttons and the room between them (the user, 2026-11-26).
        DispatchQueue.main.asyncAfter(deadline: .now() + ComposerMorph.duration) { [weak self] in
            guard let self, self.bar === view else { return }
            self.field.isHidden = true
        }
    }

    func closeBar() {
        guard let closing = bar else { return }
        bar = nil
        if closing === strip { strip.dropMoved() }
        if let outsideClicks { NSEvent.removeMonitor(outsideClicks) }
        outsideClicks = nil
        let fold: CFTimeInterval = 0.42
        morph.slowNext = fold
        foldingBack = closing
        morphNext = true
        needsLayout = true
        reportHeight()
        field.isHidden = false
        field.focus()
        DispatchQueue.main.asyncAfter(deadline: .now() + fold) { [weak self] in
            guard let self else { return }
            if self.foldingBack === closing { self.foldingBack = nil }
            guard self.bar !== closing else { return }
            closing.isHidden = true
            if closing === self.effortBar { self.effortBar.close() } else { self.strip.close() }
        }
    }

    func reportHeight() {
        guard fittingHeight != lastHeight else { return }
        lastHeight = fittingHeight
        onResize?()
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        surface.highlighted = true
        return .copy
    }

    override func draggingExited(_ sender: NSDraggingInfo?) { surface.highlighted = false }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        surface.highlighted = false
        let board = sender.draggingPasteboard
        let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        let image = urls.isEmpty ? NSImage(pasteboard: board) : nil
        return attach(urls: urls, image: image)
    }
}
