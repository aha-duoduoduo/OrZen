import AppKit
import OrZenKit

extension SidebarController {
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
        let leaving = Set(old[prefix..<(old.count - suffix)].map(Self.key))
        if next[prefix..<(next.count - suffix)].contains(where: { leaving.contains(Self.key($0)) }) {
            rearrange(from: old)
            opened = nil
            Perf.log.info("sidebar move rows=\(old.count)→\(next.count) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 1))")
            return
        }
        let oldHeight = { (index: Int) in old[index] == .spacer ? oldFill : old[index].height }
        let nextHeight = { (index: Int) in next[index] == .spacer ? nextFill : next[index].height }
        var resized = IndexSet()
        for index in 0..<prefix where oldHeight(index) != nextHeight(index) { resized.insert(index) }
        for offset in 0..<suffix where oldHeight(old.count - 1 - offset) != nextHeight(next.count - 1 - offset) {
            resized.insert(next.count - 1 - offset)
        }
        if prefix + suffix < max(old.count, next.count) || !resized.isEmpty {
            let inserted = IndexSet(integersIn: prefix..<(next.count - suffix))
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


    private func rearrange(from old: [SidebarRow]) {
        let oldKeys = old.map(Self.key), newKeys = rows.map(Self.key)
        let kept = Set(oldKeys).intersection(newKeys)
        let lowered = scroll.contentInsets.top - scrollInset
        NSAnimationContext.beginGrouping()
        NSAnimationContext.current.duration = Self.reordering
        NSAnimationContext.current.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        table.beginUpdates()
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
        table.noteHeightOfRows(withIndexesChanged: IndexSet(rows.indices))
        NSAnimationContext.endGrouping()
        // The top goes back up as the rows move, from where the fingers left it: only now, as
        // the scroll view lays the table out again and the table must have the new rows to.
        if lowered > 0 {
            scroll.contentInsets.top = scrollInset
            scroll.contentView.setBoundsOrigin(NSPoint(x: 0, y: -scrollInset))
            scroll.reflectScrolledClipView(scroll.contentView)
        }
        if lowered > 0, let layer = table.layer {
            let back = CASpringAnimation(perceptualDuration: 2 * .pi / SidebarPull.springBack, bounce: 0)
            back.keyPath = "transform.translation.y"
            back.fromValue = layer.superlayer?.contentsAreFlipped() == true ? lowered : -lowered
            back.toValue = 0
            back.duration = back.settlingDuration
            layer.add(back, forKey: "pullBack")
        }
        clearedSelection = app.selection
        refreshVisible()
    }

    static let reordering: CFTimeInterval = 0.3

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

    static let risingCurve = CAMediaTimingFunction(name: .easeInEaseOut)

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
