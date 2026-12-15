import AppKit
import OrZenKit

/// Where the Mac's transcript is: following the foot as the answer arrives, gliding there and
/// settling down as rows go, keeping what is read in place as rows change above it, the space
/// above a short conversation, the fades at the top and the foot, and the scroller.
extension TranscriptController {
    /// Follows the newest text again: you sent a message, so you look at the bottom.
    func follow() {
        model?.dropUnread()
        pinned = true
        scrollToBottom()
        updateAway()
    }

    /// Back down to the newest, as the button over the composer asks: from far up, to a screen
    /// above the foot at once, the rest a glide, so the rows on the way are not all drawn.
    func goToBottom() {
        model?.dropUnread()
        pinned = true
        rail.picked = nil
        table.tile()
        let foot = max(-insets.top, settledHeight - clip.bounds.height + insets.bottom)
        let near = foot - clip.bounds.height
        if clip.bounds.origin.y < near {
            place.set(near, quietly: true)
            clip.scroll(to: NSPoint(x: 0, y: near))
        }
        glideToBottom(from: clip.bounds.origin.y)
        updateAway()
    }

    func updateAway() {
        let foot = settledHeight - clip.bounds.height + insets.bottom
        setAway(!pinned && foot - clip.bounds.origin.y > 160)
    }

    var clip: NSClipView { scrollView.contentView }

    /// The table's height once the space above is where it is going, as far as it is followed: an
    /// answer arriving is laid out a little ahead of what shows of it (`StreamPacer.lift`).
    var settledHeight: CGFloat { contentHeight - pacer.lift + spacer }

    var isAtBottom: Bool {
        let maxY = settledHeight - clip.bounds.height + insets.bottom
        return clip.bounds.origin.y >= maxY - 8
    }

    /// The place with the last row, as far as it is followed, at the bottom of the view.
    var foot: CGFloat { max(-insets.top, settledHeight - clip.bounds.height + insets.bottom) }

    /// The insets with the room an answer's next line opens under the rows.
    var roomyInsets: NSEdgeInsets {
        var roomy = insets
        roomy.bottom += pacer.room
        return roomy
    }

    /// Following the foot. The foot as it was: there at once. What came in at the foot glides into
    /// view from where the old foot was on screen, so rows that changed above it (a turn's work
    /// folding as it ends, history arriving) move out of sight without moving what is read. What
    /// left the foot lets the rows above settle down.
    func followFoot(previous: [TranscriptRow], heights previousHeights: [CGFloat], origin: CGFloat, oldFoot: CGFloat, oldSpacer: CGFloat) {
        guard let last = previous.last, let index = index(of: last.id) else { return glideToBottom(from: origin) }
        if index == rows.count - 1, rows[index] == last, previousHeights.last == rowHeights.last {
            return place.isMoving ? glideToBottom(from: origin) : scrollToBottom()
        }
        // A short conversation's rows move with the space above them; the place stays at the top.
        guard spacer <= 1, oldSpacer <= 1 else { return glideToBottom(from: origin) }
        table.tile()
        let bottom = table.rect(ofRow: index + 1).minY + (previousHeights.last ?? 0)
        let shift = bottom - clip.bounds.height + insets.bottom - oldFoot
        if abs(shift) > 0.5 {
            place.shift(by: shift)
            clip.scroll(to: NSPoint(x: 0, y: origin + shift))
        }
        glideToBottom(from: origin + shift)
    }

    func scrollToBottom() {
        table.tile()
        let y = max(-insets.top, settledHeight - clip.bounds.height + insets.bottom)
        place.set(y, quietly: true)
        releaseHeldRoom()
        // Not through the scroll view, which would show the overlay scroller as if the person had
        // scrolled; `scrolled` sets the scroller.
        clip.scroll(to: NSPoint(x: 0, y: y))
    }

    /// Glides down to the foot; new text arriving on the way turns the glide from where it is, at
    /// the speed it has. What leaves the foot (a card answered, a turn's steps folded) lets the
    /// rows above settle down, as the space above them does in a short conversation: the place
    /// before the change is kept, with room held under the rows, and glides to the new foot. One
    /// spring moves the place either way, so a settle and a glide never pull against each other.
    func glideToBottom(from origin: CGFloat) {
        table.tile()
        let y = max(-insets.top, settledHeight - clip.bounds.height + insets.bottom)
        if y < origin - 0.5 { return settle(from: origin, to: y) }
        // Right behind an answer arriving it goes on at the speed it has.
        guard y > clip.bounds.origin.y + 0.5 || place.isMoving && pacer.live != nil else { return scrollToBottom() }
        if !place.isMoving { place.set(clip.bounds.origin.y, quietly: true) }
        if scrollView.contentInsets.bottom < roomyInsets.bottom { scrollView.contentInsets = roomyInsets }
        place.response = following
        place.follow(y, in: table)
    }

    func placeMoved() {
        let pixels = pixelScale
        clip.scroll(to: NSPoint(x: 0, y: (place.value * pixels).rounded() / pixels))
        // At rest, the room held under the rows for a settle goes.
        if !place.isMoving { releaseHeldRoom() }
    }

    /// Words rewritten at the foot: the place goes to the new foot with the rows, over the
    /// rewrite and on its curve, so the last row stays where it is. A passage getting shorter
    /// keeps room under the rows until then: the place, past the new end, was cut back at once.
    func easeToFoot(from origin: CGFloat) {
        table.tile()
        let y = foot
        guard abs(y - origin) > 0.5 else { return scrollToBottom() }
        place.set(y, quietly: true)
        var held = insets
        held.bottom += max(0, origin - y)
        scrollView.contentInsets = held
        clip.scroll(to: NSPoint(x: 0, y: origin))
        NSAnimationContext.runAnimationGroup { context in
            context.duration = Rewrite.duration
            context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            clip.animator().setBoundsOrigin(NSPoint(x: 0, y: y))
        } completionHandler: { [weak self] in
            self?.releaseHeldRoom()
        }
    }

    func settle(from origin: CGFloat, to foot: CGFloat) {
        var held = roomyInsets
        held.bottom += max(0, origin - foot)
        scrollView.contentInsets = held
        clip.scroll(to: NSPoint(x: 0, y: origin))
        if !place.isMoving { place.set(origin, quietly: true) }
        place.response = following
        place.follow(foot, in: table)
    }

    /// The spring to the foot: slower while an answer comes, which the place it shows up to makes up for.
    private var following: CGFloat { pacer.live == nil ? 0.3 : StreamPacer.response }

    func releaseHeldRoom() {
        if scrollView.contentInsets.bottom != roomyInsets.bottom { scrollView.contentInsets = roomyInsets }
    }

    /// A jump elsewhere (a match, a step, one of your messages) takes over from a glide on its
    /// way to the foot, which would otherwise pull the place back after it.
    func stopGliding() {
        if place.isMoving { place.set(clip.bounds.origin.y, quietly: true) }
        releaseHeldRoom()
    }

    func restore(_ kept: OnScreen) {
        table.tile()
        // Nothing of what was on screen is left: the place stays where it is.
        guard let found = spot(of: kept) else { return }
        let y = max(-insets.top, table.rect(ofRow: found.index + 1).minY - found.offset - insets.top)
        // Rows closed below leave the view short of rows: those above settle down to fill it.
        if y > foot + 0.5 { return settle(from: y, to: foot) }
        place.set(y, quietly: true)
        releaseHeldRoom()
        clip.scroll(to: NSPoint(x: 0, y: y))
    }

    /// Shown again after another conversation: at its foot if it follows the foot, any move it had
    /// on its way finished.
    func cameIntoView() {
        guard !rows.isEmpty else { return }
        if pinned { scrollToBottom() } else { stopGliding() }
        updateAway()
    }

    @objc func scrollingEnded() {
        userScrolled()
        scrolling = false
        sectionsMoved()
        fetchFarPrompts()
        if rail.marks.count >= FarPrompts.most { updateRail() }
    }

    @objc func userScrolled() {
        scrolling = true
        existingPassageBar?.hide()
        // The person's hand takes over from a glide on its way.
        if place.isMoving { place.set(clip.bounds.origin.y, quietly: true) }
        pinned = isAtBottom
        updateAway()
        pendingAnchor = nil
        model?.dropUnread()
        thumb.flash()
        if rail.picked != nil {
            rail.picked = nil
            lightRail()
        }
    }

    @objc func scrolled() {
        syncScroller()
        placePassageBar()
        lightRail()
        updateAway()
        sectionsMoved()
        guard let model, let host else { return }
        guard model.hasMoreBefore else {
            #if ORZEN_TEST_HOOKS
            if clip.bounds.origin.y + insets.top <= 1 { MotionProbe.mark("top") }
            #endif
            return
        }
        guard clip.bounds.origin.y + insets.top < 800 else { return }
        // The rest is already on its way: what has arrived goes in now.
        if model.loadingHistory { model.historyWanted = true } else { host.loadHistory(model.id) }
    }

    /// The text fades out under the title and toward the composer: a mask over the transcript, not
    /// a color laid on it, so the frosted ground shows through. The mask is on the scroll view, so
    /// it stays put while the text scrolls; the scroller's column at the right edge is left whole,
    /// so the scroller runs the full height unfaded.
    func updateFade() {
        guard let layer = scrollView.layer else { return }
        let bounds = layer.bounds
        guard bounds.height > 0, fades.bottom.upperBound > fades.top.upperBound else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if layer.mask !== fadeMask {
            fade.colors = [NSColor.clear, .black, .black, .clear].map(\.cgColor)
            // The scroll view's layer is flipped, so (0.5, 0) is the top edge.
            fade.startPoint = CGPoint(x: 0.5, y: 0)
            fade.endPoint = CGPoint(x: 0.5, y: 1)
            scrollerColumn.backgroundColor = NSColor.black.cgColor
            fadeMask.addSublayer(fade)
            fadeMask.addSublayer(scrollerColumn)
            layer.mask = fadeMask
        }
        fadeMask.frame = bounds
        fade.frame = bounds
        let width = Self.scrollerColumn
        scrollerColumn.frame = CGRect(x: bounds.width - width, y: fades.top.lowerBound, width: width, height: max(0, bounds.height - fades.top.lowerBound))
        let stops = [fades.top.lowerBound, fades.top.upperBound, fades.bottom.lowerBound, fades.bottom.upperBound]
        fade.locations = stops.map { NSNumber(value: Double(min(1, max(0, $0 / bounds.height)))) }
        CATransaction.commit()
    }

    /// The scroll thumb where the text is: its place among the rows and how much of them shows.
    /// It comes into sight only when the reader scrolls (`userScrolled`), not as the text moves
    /// by itself: an answer arriving, a conversation opened at its foot.
    func syncScroller() {
        let held = scrollView.contentInsets
        let height = clip.bounds.height
        let range = table.frame.height - (height - held.top - held.bottom)
        let value = range > 0 ? min(1, max(0, (clip.bounds.origin.y + held.top) / range)) : 0
        thumb.set(value: value, share: min(1, height / max(1, table.frame.height + held.top + held.bottom)))
    }

    /// Down the right edge where the text shows, from under the title to just above the
    /// composer: beside the composer it would stand for no text.
    func placeThumb() {
        let bounds = scrollView.bounds
        let top = fades.top.lowerBound + 4, bottom = fades.bottom.upperBound - 8
        thumb.frame = CGRect(x: bounds.width - ScrollThumb.column, y: scrollView.isFlipped ? top : bounds.height - bottom,
                             width: ScrollThumb.column, height: max(0, bottom - top))
    }

    /// The thumb dragged: the text goes with it, as scrolled by hand.
    func drag(to value: CGFloat) {
        stopGliding()
        let held = scrollView.contentInsets
        let range = table.frame.height - (clip.bounds.height - held.top - held.bottom)
        guard range > 0 else { return }
        let y = value * range - held.top
        place.set(y, quietly: true)
        clip.scroll(to: NSPoint(x: 0, y: y))
        userScrolled()
        // The thumb tells of no end.
        scrolling = false
    }

    /// The scroll thumb's column, left whole by the fades; the text column never reaches it.
    static let scrollerColumn: CGFloat = 18

    @objc func resized() {
        updateFade()
        placeRail()
        placeThumb()
        if waitingForWidth, scrollView.bounds.width > 0 {
            openNow()
            return
        }
        let width = requestedColumnWidth
        if width != columnWidth {
            if rewrapsBeforeCardAnimation, rows.count <= TranscriptLayout.laidOutRows {
                let spot = pinned ? nil : onScreen()
                measureAgain(width: width)
                table.reloadData()
                measureAllRows()
                updateSpacer(keep: !pinned)
                if pinned { scrollToBottom() } else if let spot { restore(spot) }
                syncScroller()
                return
            }
            scheduleBuild()
        }
        let spot = pinned ? nil : onScreen()
        updateSpacer(keep: !pinned)
        if pinned { scrollToBottom() } else if let spot { restore(spot) }
    }

    /// The space above the rows that keeps a short conversation at the bottom; nil once the rows
    /// fill the view.
    func shortSpacer() -> CGFloat? {
        let content = rowHeights.reduce(0, +) - pacer.lift
        let available = scrollView.bounds.height - insets.top - insets.bottom
        return available - content > 1 ? available - content : nil
    }

    /// Short conversations sit at the bottom, just above the composer, as the design draws them.
    /// The space above changes over a moment, a frame at a time, so the rows move as one: what
    /// arrives at the foot (the answer as it streams) pushes them up as a long conversation glides
    /// to its foot, and when the conversation gets shorter (a card answered, a turn's steps
    /// folded) they settle down instead of dropping.
    ///
    /// `keep`: not following the foot, the rows on screen keep their places. The space above still
    /// fills a view the rows no longer fill, but does not give way to rows that opened below.
    func updateSpacer(easing: Bool = false, keep: Bool = false) {
        let content = rowHeights.reduce(0, +)
        let available = scrollView.bounds.height - insets.top - insets.bottom
        // More space than the rows need, kept while they did not follow the foot: it goes at once
        // as they follow it again, nothing on screen moving for it.
        let overfull = spacer > 1 && spacer + contentHeight - shownLift > available + 0.5
        contentHeight = content
        shownLift = pacer.lift
        updateAway()
        var next = max(1, available - content + pacer.lift)
        if keep { next = max(next, spacer) }
        guard abs(next - spacer) > 0.5 else { return }
        spacer = next
        guard easing, !overfull else { return shownSpacer.set(next) }
        shownSpacer.response = following
        shownSpacer.follow(next, in: table)
    }

    func spacerMoved() {
        withoutSliding { table.noteHeightOfRows(withIndexesChanged: [0]) }
    }
}

/// A transcript's scroll view. Clear, as one being drawn ahead or one just left is for a frame, it
/// takes no clicks or scrolling: the one on screen under it does.
final class TranscriptScrollView: NSScrollView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        alphaValue > 0 ? super.hitTest(point) : nil
    }
}
