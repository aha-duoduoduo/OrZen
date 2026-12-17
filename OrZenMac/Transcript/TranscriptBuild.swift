import AppKit
import OrZenKit

extension TranscriptController {
    /// Opening a conversation builds right away, so its first frame already shows the text. With
    /// much history loaded, only the newest turns are built here, enough for the screen at the
    /// bottom; the rest follows from the background and goes in above. Bound before the view has
    /// its width (the window opening), it is built off the main thread at the column's full
    /// width meanwhile, and taken here if that is the width it gets.
    func openNow() {
        guard scrollView.bounds.width > 0 else {
            waitingForWidth = true
            buildEarly()
            return
        }
        waitingForWidth = false
        columnWidth = requestedColumnWidth
        guard let model, let (input, partial, _) = opening(model) else { return }
        let started = ContinuousClock.now
        let early = self.early
        self.early = nil
        let taken = early?.fits(input) == true
        var prepared = taken ? early!.wait() : TranscriptLayout.prepare(input, texts: [:], markdown: [:])
        prepared.quiet = input.quiet
        apply(prepared, initial: true)
        if partial { scheduleBuild() }
        Perf.log.info("transcript open rows=\(prepared.rows.count) items=\(input.items.count) early=\(taken) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 1))")
    }

    /// The window opening lays out 68 rows of a conversation in 25 to 35 ms on the main thread;
    /// started as the transcript is bound, they are laid out while the window is still made.
    private func buildEarly() {
        guard early == nil, let model, var (input, _, _) = opening(model) else { return }
        input.width = Theme.column
        early = EarlyBuild(input)
    }

    func update(from previous: [TranscriptRow], heights previousHeights: [CGFloat], indexes: [String: Int], rising: Bool, easing: Bool = false) {
        for view in appearing { view.alphaValue = 1 }
        appearing = []
        let changes = RowChanges(from: previous, heights: previousHeights, to: rows, indexes: indexes)
        var removed = changes.removed, inserted = changes.inserted
        removed.shift(startingAt: 0, by: 1)
        inserted.shift(startingAt: 0, by: 1)
        let changed = IndexSet(changes.changed(heights: rowHeights, blanks: rowPlaces.blanks).map { $0 + 1 })
        // Rows opening between others in a short conversation (a turn's steps, a step's output):
        // their room comes out of the space above, so what is above moves up over a moment and what
        // is below stays; they appear in the room once it is there, never over the rows below.
        // Rows arriving at the foot take their place at once.
        if rising, removed.isEmpty, !inserted.isEmpty, changes.below > 0, spacer > 1, let next = shortSpacer(), next > 1 {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.28
                context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                table.beginUpdates()
                table.insertRows(at: inserted, withAnimation: [])
                table.endUpdates()
                for index in inserted {
                    guard let view = table.rowView(atRow: index, makeIfNecessary: false) else { continue }
                    view.alphaValue = 0
                    self.appearing.append(view)
                }
                if !changed.isEmpty {
                    table.noteHeightOfRows(withIndexesChanged: changed)
                    table.reloadData(forRowIndexes: changed, columnIndexes: [0])
                }
                spacer = next
                shownSpacer.set(next, quietly: true)
                table.noteHeightOfRows(withIndexesChanged: [0])
            }
            let fading = appearing
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) { [weak self] in
                guard let self else { return }
                let still = fading.filter { view in self.appearing.contains { $0 === view } }
                self.appearing.removeAll { view in still.contains { $0 === view } }
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.16
                    for view in still { view.animator().alphaValue = 1 }
                }
            }
            return
        }
        let change = { (body: () -> Void) in
            if easing {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = Rewrite.duration
                    context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                    body()
                }
            } else {
                self.withoutSliding(body)
            }
        }
        change {
            if !removed.isEmpty || !inserted.isEmpty {
                table.beginUpdates()
                if !removed.isEmpty { table.removeRows(at: removed, withAnimation: []) }
                if !inserted.isEmpty { table.insertRows(at: inserted, withAnimation: []) }
                table.endUpdates()
            }
            if !changed.isEmpty {
                table.noteHeightOfRows(withIndexesChanged: changed)
                table.reloadData(forRowIndexes: changed, columnIndexes: [0])
            }
        }
    }

    func withoutSliding(_ change: () -> Void) {
        NSAnimationContext.beginGrouping()
        NSAnimationContext.current.duration = 0
        NSAnimationContext.current.allowsImplicitAnimation = false
        change()
        NSAnimationContext.endGrouping()
    }

    /// The table measures rows it has not shown only when it needs them, and counts an estimate
    /// for them until then: after history went in above, a long transcript's height was off by
    /// thousands of points and changed as the rows came into view, so the foot, worked out from
    /// the rows' own heights, lay far above or below the last row. Asked where each row is, it
    /// measures them all now (asking for the last row's place, or noting every row's height as
    /// changed, still left estimates); the heights are already worked out, so 1,300 rows take
    /// under a millisecond. With the last row where the heights put it, none is an estimate.
    func measureAllRows() {
        let last = table.rect(ofRow: table.numberOfRows - 1).maxY
        if abs(last - height(ofRow: 0) - rowHeights.reduce(0, +)) < 0.1 { return }
        for row in 0..<table.numberOfRows { _ = table.rect(ofRow: row) }
    }
}

/// A conversation's first build, begun off the main thread before its view has a width.
final class EarlyBuild: @unchecked Sendable {
    private let input: LayoutInput
    private let done = DispatchSemaphore(value: 0)
    private var result: PreparedLayout?

    init(_ input: LayoutInput) {
        self.input = input
        DispatchQueue.global(qos: .userInteractive).async { [self] in
            result = TranscriptLayout.prepare(input, texts: [:], markdown: [:])
            done.signal()
        }
    }

    func fits(_ other: LayoutInput) -> Bool {
        input.width == other.width && input.fontScale == other.fontScale && input.revision == other.revision && input.items.count == other.items.count
            && input.cwd == other.cwd && input.defaultAgent == other.defaultAgent
    }

    func wait() -> PreparedLayout {
        done.wait()
        return result!
    }
}
