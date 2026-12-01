import AppKit
import OrZenKit
import SwiftUI

extension TranscriptController {
    // MARK: Rewriting in another language

    /// Whether a row shows words of these items: an answer's blocks, a thought opened.
    private func rewrites(_ row: TranscriptRow, _ ids: Set<String>) -> Bool {
        guard let item = row.id.split(separator: "#").first.map(String.init), ids.contains(item), row.id.contains("#") else { return false }
        switch row.content {
        case .block, .detail: return true
        default: return false
        }
    }

    /// The rows of these items on screen, each as a picture of what it shows now, by row.
    func snapshot(_ ids: Set<String>) -> [String: NSImage] {
        var pictures: [String: NSImage] = [:]
        let visible = table.rows(in: table.visibleRect)
        for index in visible.location..<NSMaxRange(visible) where index > 0 && index <= rows.count && rewrites(rows[index - 1], ids) {
            guard let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false), cell.bounds.height > 0,
                  let image = Self.picture(of: cell) else { continue }
            pictures[rows[index - 1].id] = image
        }
        return pictures
    }

    /// What a cell shows on screen now, from its layers: drawn again off screen, a text that had
    /// taken over its laid-out words came out blank.
    private static func picture(of view: NSView) -> NSImage? {
        guard let layer = view.layer else { return nil }
        // The light passing over words being translated is lifted for the picture: with it on,
        // the words came out blank.
        var lifted: [(CALayer, CALayer)] = []
        func lift(_ layer: CALayer) {
            if let mask = layer.mask, mask.animation(forKey: "sweep") != nil { lifted.append((layer, mask)); layer.mask = nil }
            layer.sublayers?.forEach(lift)
        }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        lift(layer)
        defer {
            for (owner, mask) in lifted { owner.mask = mask }
            CATransaction.commit()
        }
        let scale = view.window?.backingScaleFactor ?? 2
        let size = view.bounds.size
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale),
                                         bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                         bytesPerRow: 0, bitsPerPixel: 0), let context = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        let cg = context.cgContext
        cg.scaleBy(x: scale, y: scale)
        // The layer draws top down when its geometry is flipped; the picture's rows run bottom up.
        if layer.isGeometryFlipped || layer.contentsAreFlipped() {
            cg.translateBy(x: 0, y: size.height)
            cg.scaleBy(x: 1, y: -1)
        }
        layer.render(in: cg)
        let image = NSImage(size: size)
        image.addRepresentation(rep)
        return image
    }

    /// The old words go ahead of an edge running down the passage, the new ones come in behind it.
    /// Each row's old picture lies in its own row, moving with it as the rows take their new
    /// heights and clipped by it: a passage getting shorter never covers what follows it. Laid in
    /// the table where the row ends up, the pictures stood still while the rows around them
    /// moved, the last one under the line after it.
    func rewrite(_ ids: Set<String>, from before: [String: NSImage]) {
        table.layoutSubtreeIfNeeded()
        var rect = NSRect.null
        var cells: [(id: String, cell: TranscriptCell, minY: CGFloat)] = []
        for index in 1..<table.numberOfRows where index <= rows.count && rewrites(rows[index - 1], ids) {
            let frame = table.rect(ofRow: index)
            rect = rect.union(frame)
            if let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? TranscriptCell { cells.append((rows[index - 1].id, cell, frame.minY)) }
        }
        guard !rect.isNull else { return }
        let top = rect.minY
        let height = max(rect.height, cells.reduce(CGFloat(0)) { $0 + (before[$1.id]?.size.height ?? 0) })
        for (id, cell, minY) in cells {
            cell.wantsLayer = true
            guard let layer = cell.layer else { continue }
            Rewrite.wipe(layer, offset: minY - top, height: height, showing: true, topDown: cell.isFlipped == layer.contentsAreFlipped())
            guard let image = before[id], let row = cell.superview else { continue }
            let place = row.convert(cell.bounds, from: cell)
            let picture = NSImageView(frame: CGRect(x: place.minX, y: row.isFlipped ? place.minY : place.maxY - image.size.height,
                                                    width: image.size.width, height: image.size.height))
            picture.image = image
            picture.imageScaling = .scaleNone
            picture.wantsLayer = true
            let clipped = row.clipsToBounds
            row.clipsToBounds = true
            row.addSubview(picture)
            let done = {
                picture.removeFromSuperview()
                row.clipsToBounds = clipped
            }
            if let pictureLayer = picture.layer {
                Rewrite.wipe(pictureLayer, offset: minY - top, height: height, showing: false, topDown: false, completion: done)
            } else {
                done()
            }
        }
    }

    /// A light passes over the words being put into Chinese until they arrive.
    func showWaiting() {
        guard let model else { return }
        let visible = table.rows(in: table.visibleRect)
        for index in visible.location..<NSMaxRange(visible) where index > 0 && index <= rows.count {
            guard case .block = rows[index - 1].content, let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? TextCell,
                  let item = rows[index - 1].id.split(separator: "#").first.map(String.init) else { continue }
            cell.setWaiting(model.translating.contains(item))
        }
    }

    /// Opened from a notice: the answer not read yet starts under the title, where reading begins.
    func scrollToUnread() {
        guard let index = unreadRow() else { return }
        model?.dropUnread()
        stopGliding()
        table.tile()
        let y = min(foot, max(-insets.top, table.rect(ofRow: index + 1).minY - fades.top.upperBound - 8))
        place.set(y, quietly: true)
        clip.scroll(to: NSPoint(x: 0, y: y))
        scrollView.reflectScrolledClipView(clip)
        pinned = isAtBottom
        updateAway()
    }
}
