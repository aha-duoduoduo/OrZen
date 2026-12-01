import AppKit
import OrZenKit

/// How the sidebar's rows change: only the span between the rows that stay is replaced, the rows
/// under it gliding to their places while those coming in fade in as the opening space reaches
/// them; rows that changed places, another layout or machine slide to their places.
extension SidebarController {
    /// Rows that stay keep their views and change only what they show. Rows keep their order, so
    /// what changed lies between the rows that match at the start and at the end; only that span
    /// is replaced.
    func reload() {
        let started = ContinuousClock.now
        let old = rows, next = SidebarRow.rows(app)
        let oldFill = fill, nextFill = fill(for: next)
        appearing = [:]
        rows = next
        fill = nextFill
        guard !old.isEmpty else {
            table.reloadData()
            shownList = (app.listOrder, app.listScope)
            return
        }
        // Another order or machine: the same conversations laid out again, in place.
        if shownList.order != app.listOrder || shownList.scope != app.listScope {
            shownList = (app.listOrder, app.listScope)
            rearrange(from: old)
            Perf.log.info("sidebar rearrange rows=\(old.count)→\(next.count) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 1))")
            return
        }
        let shared = min(old.count, next.count)
        var prefix = 0
        while prefix < shared, old[prefix].isSame(as: next[prefix]) { prefix += 1 }
        var suffix = 0
        while suffix < shared - prefix, old[old.count - 1 - suffix].isSame(as: next[next.count - 1 - suffix]) { suffix += 1 }
        // A conversation that changed places (pinned or not, or with something new): the rows
        // slide to theirs as in another order, as the phone's list does (the user asked: replaced
        // where they were, they showed at once in their new places).
        let leaving = Set(old[prefix..<(old.count - suffix)].map(Self.key))
        if next[prefix..<(next.count - suffix)].contains(where: { leaving.contains(Self.key($0)) }) {
            rearrange(from: old)
            opened = nil
            Perf.log.info("sidebar move rows=\(old.count)→\(next.count) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 1))")
            return
        }
        // Rows that stay may change height too (the space after an open group, the spacer over
        // the foot): in the same update, so everything under the change moves as one.
        let oldHeight = { (index: Int) in old[index] == .spacer ? oldFill : old[index].height }
        let nextHeight = { (index: Int) in next[index] == .spacer ? nextFill : next[index].height }
        var resized = IndexSet()
        for index in 0..<prefix where oldHeight(index) != nextHeight(index) { resized.insert(index) }
        for offset in 0..<suffix where oldHeight(old.count - 1 - offset) != nextHeight(next.count - 1 - offset) {
            resized.insert(next.count - 1 - offset)
        }
        if prefix + suffix < max(old.count, next.count) || !resized.isEmpty {
            // The rows under the change glide to their places; rows going leave at once. Rows
            // coming in show as the space opening under the group reaches them, so the opening
            // and the rows are one motion: on the see-through panel rows passing over each other
            // would lay text over text.
            let inserted = IndexSet(integersIn: prefix..<(next.count - suffix))
            // A long group opening or closing would send the rows under it gliding a screen or
            // more, in from off screen: they take their places at once, and the rows coming in
            // show down the screen as the space would have opened.
            let removed = (prefix..<(old.count - suffix)).reduce(CGFloat(0)) { $0 + oldHeight($1) }
            let added = inserted.reduce(CGFloat(0)) { $0 + nextHeight($1) }
            let far = abs(added - removed) > scroll.contentView.bounds.height / 2
            if old.count - suffix == prefix, !inserted.isEmpty {
                let top = prefix > 0 ? table.rect(ofRow: prefix - 1).maxY : 0
                // A group at the foot opening: the spacer over it gives way, so the space opens
                // upward, the group's name rising, and down only for what the spacer cannot give.
                let spacer = next[..<prefix].lastIndex(of: .spacer)
                let rising = far || spacer == nil ? 0 : min(added, max(0, oldFill - nextFill))
                schedule(inserted, height: nextHeight, over: far ? max(1, scroll.contentView.bounds.maxY - top) : max(1, added), rising: rising)
            }
            let change = {
                self.table.beginUpdates()
                self.table.removeRows(at: IndexSet(integersIn: prefix..<(old.count - suffix)), withAnimation: [])
                self.table.insertRows(at: inserted, withAnimation: [])
                if !resized.isEmpty { self.table.noteHeightOfRows(withIndexesChanged: resized) }
                self.table.endUpdates()
            }
            NSAnimationContext.beginGrouping()
            NSAnimationContext.current.duration = far ? 0 : Self.opening
            NSAnimationContext.current.timingFunction = Self.openingCurve
            change()
            NSAnimationContext.endGrouping()
            if far, inserted.isEmpty {
                // The rows that closed up under the change: in where they are now.
                let visible = table.rows(in: table.visibleRect)
                let now = CACurrentMediaTime()
                for index in max(prefix, visible.location)..<NSMaxRange(visible) {
                    if let view = table.view(atColumn: 0, row: index, makeIfNecessary: false) { fadeIn(view, from: now, over: 0.18) }
                }
            }
            if let id = opened, let header = next.firstIndex(where: { Self.groupId($0) == id }) {
                reveal(from: header, count: inserted.count)
            }
        }
        opened = nil
        refreshVisible()
    }


    /// The list in another order or for another machine, or with rows that changed places, changed
    /// as the phone's list changes (its diffable data source): the rows in both slide from where they were to where they go,
    /// those leaving fade out where they were and those coming fade in where they go, all at once;
    /// the list keeps where it is scrolled. Only rows on the screen move, so it costs the same
    /// however long the list is.
    private func rearrange(from old: [SidebarRow]) {
        let oldKeys = old.map(Self.key), newKeys = rows.map(Self.key)
        let kept = Set(oldKeys).intersection(newKeys)
        // A pull that changed the order left the list's top lowered.
        let lowered = scroll.contentInsets.top - SidebarPull.inset
        NSAnimationContext.beginGrouping()
        NSAnimationContext.current.duration = Self.reordering
        NSAnimationContext.current.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        table.beginUpdates()
        // Each call works on the rows as the calls before it left them, as an array does.
        let leaving = IndexSet(oldKeys.indices.filter { !kept.contains(oldKeys[$0]) })
        table.removeRows(at: leaving, withAnimation: .effectFade)
        var current = oldKeys.filter { kept.contains($0) }
        for (index, key) in newKeys.filter({ kept.contains($0) }).enumerated() {
            guard let from = current[index...].firstIndex(of: key), from != index else { continue }
            table.moveRow(at: from, to: index)
            current.remove(at: from)
            current.insert(key, at: index)
        }
        table.insertRows(at: IndexSet(newKeys.indices.filter { !kept.contains(newKeys[$0]) }), withAnimation: .effectFade)
        table.endUpdates()
        // A row keeps its height as it moves; some are spaced differently in the other order.
        table.noteHeightOfRows(withIndexesChanged: IndexSet(rows.indices))
        NSAnimationContext.endGrouping()
        // The top goes back up as the rows move, from where the fingers left it: only now, as
        // the scroll view lays the table out again and the table must have the new rows to.
        if lowered > 0 {
            scroll.contentInsets.top = SidebarPull.inset
            scroll.contentView.setBoundsOrigin(NSPoint(x: 0, y: -SidebarPull.inset))
            scroll.reflectScrolledClipView(scroll.contentView)
        }
        if lowered > 0, let layer = table.layer {
            // On the spring the list goes back up on when a pull does not change it.
            let back = CASpringAnimation(perceptualDuration: 2 * .pi / SidebarPull.springBack, bounce: 0)
            back.keyPath = "transform.translation.y"
            // Down as its superlayer counts it: the table's own flip does not turn its transform.
            back.fromValue = layer.superlayer?.contentsAreFlipped() == true ? lowered : -lowered
            back.toValue = 0
            back.duration = back.settlingDuration
            layer.add(back, forKey: "pullBack")
        }
        clearedSelection = app.selection
        refreshVisible()
    }

    /// How long the rows take to their new places, as the phone's list takes.
    static let reordering: CFTimeInterval = 0.3

    /// What a row shows, the same in either order: a conversation, a project, the chats, the archive.
    private static func key(_ row: SidebarRow) -> String {
        switch row {
        case .conversation(let host, let id, _, _): "c|\(host)|\(id)"
        case .group(let host, let key, _, _, _): "g|\(host)|\(key)"
        case .chats: "chats"
        case .archive: "archive"
        case .empty(let text): "e|\(text)"
        case .more(let group, _, _, _): "m|\(group)"
        case .less(let group): "l|\(group)"
        case .day(let day, _, _, _): "d|\(day.rawValue)"
        case .spacer: "spacer"
        }
    }

    /// When each row coming in shows: as soon as the space opening under the group (`span`
    /// points, on the opening's curve and time) has gone more than half past it, quickly. Rows
    /// the space does not reach are off screen and show as they are. Of the space, `rising` opens
    /// upward, the rows over it going up (a group at the list's foot), uncovering the rows from the
    /// bottom; the rest opens downward.
    func schedule(_ inserted: IndexSet, height: (Int) -> CGFloat, over span: CGFloat, rising: CGFloat = 0) {
        let now = CACurrentMediaTime()
        appearing = [:]
        var offset: CGFloat = 0
        for index in inserted where offset < span {
            let height = height(index)
            // Rising, the name over the space starts where the last row ends: a row shows once the
            // name has gone a fifth of a row past it. The spacer's height changes on the table's own
            // curve, slow at first (measured on a recording: on the opening's curve the two titles
            // lay over each other for a few frames).
            if offset < rising {
                let progress = min(1, max(0, 1 - (offset - height * 0.2) / rising))
                appearing[index] = (now + Self.opening * Self.time(reaching: progress, on: Self.risingCurve), 0.12)
            } else {
                let progress = min(1, max(0, (offset + height * 0.55 - rising) / max(1, span - rising)))
                appearing[index] = (now + Self.opening * Self.time(reaching: progress), 0.12)
            }
            offset += height
        }
    }

    /// How the rows over a group at the list's foot rise as it opens.
    static let risingCurve = CAMediaTimingFunction(name: .easeInEaseOut)

    /// The share of the opening's time at which it has gone `progress` of its way.
    static func time(reaching progress: CGFloat, on curve: CAMediaTimingFunction = openingCurve) -> CFTimeInterval {
        var first: [Float] = [0, 0], second: [Float] = [0, 0]
        curve.getControlPoint(at: 1, values: &first)
        curve.getControlPoint(at: 2, values: &second)
        func bezier(_ t: Double, _ a: Float, _ b: Float) -> Double { 3 * (1 - t) * (1 - t) * t * Double(a) + 3 * (1 - t) * t * t * Double(b) + t * t * t }
        var low = 0.0, high = 1.0
        for _ in 0..<24 {
            let middle = (low + high) / 2
            if bezier(middle, first[1], second[1]) < Double(progress) { low = middle } else { high = middle }
        }
        return bezier((low + high) / 2, first[0], second[0])
    }

    /// A row coming in: it fades in as the space reaches it, carried down a little as the rows
    /// under it are.
    func fadeIn(_ cell: NSView, from start: CFTimeInterval, over length: CFTimeInterval) {
        cell.wantsLayer = true
        guard let layer = cell.layer else { return }
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = 0
        fade.toValue = 1
        fade.beginTime = start
        fade.duration = length
        fade.fillMode = .backwards
        let carry = CABasicAnimation(keyPath: "transform.translation.y")
        carry.fromValue = layer.isGeometryFlipped ? -5 : 5
        carry.toValue = 0
        carry.beginTime = start
        carry.duration = length + 0.12
        carry.fillMode = .backwards
        carry.timingFunction = CAMediaTimingFunction(name: .easeOut)
        layer.add(fade, forKey: "appear")
        layer.add(carry, forKey: "appearCarry")
    }
}
