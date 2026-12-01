import CoreGraphics

/// A folder or a page in the theme's two grays, for files waiting to be sent: the system's own
/// icons are colored and do not sit with the rest. Drawn in a flipped context, centered in `rect`.
enum FileGlyph {
    static func draw(folder: Bool, in context: CGContext, rect: CGRect) {
        let unit = min(rect.width, rect.height) / 36
        context.saveGState()
        context.translateBy(x: rect.midX - 18 * unit, y: rect.midY - 18 * unit)
        context.scaleBy(x: unit, y: unit)
        if folder {
            // The back with its tab, the front lower and lighter.
            let back = CGMutablePath()
            back.move(to: CGPoint(x: 2, y: 9))
            back.addArc(tangent1End: CGPoint(x: 2, y: 6), tangent2End: CGPoint(x: 5, y: 6), radius: 3)
            back.addLine(to: CGPoint(x: 13, y: 6))
            back.addLine(to: CGPoint(x: 16, y: 9))
            back.addArc(tangent1End: CGPoint(x: 34, y: 9), tangent2End: CGPoint(x: 34, y: 12), radius: 3)
            back.addArc(tangent1End: CGPoint(x: 34, y: 31), tangent2End: CGPoint(x: 31, y: 31), radius: 3)
            back.addArc(tangent1End: CGPoint(x: 2, y: 31), tangent2End: CGPoint(x: 2, y: 28), radius: 3)
            back.closeSubpath()
            context.addPath(back)
            context.setFillColor(Theme.fileBack.cgColor)
            context.fillPath()
            context.addPath(CGPath(roundedRect: CGRect(x: 2, y: 13, width: 32, height: 18), cornerWidth: 3, cornerHeight: 3, transform: nil))
            context.setFillColor(Theme.fileFace.cgColor)
            context.fillPath()
        } else {
            // A page with its corner turned down.
            let page = CGMutablePath()
            page.move(to: CGPoint(x: 9, y: 3))
            page.addLine(to: CGPoint(x: 21, y: 3))
            page.addLine(to: CGPoint(x: 30, y: 12))
            page.addArc(tangent1End: CGPoint(x: 30, y: 33), tangent2End: CGPoint(x: 27, y: 33), radius: 2)
            page.addArc(tangent1End: CGPoint(x: 6, y: 33), tangent2End: CGPoint(x: 6, y: 30), radius: 2)
            page.addArc(tangent1End: CGPoint(x: 6, y: 3), tangent2End: CGPoint(x: 9, y: 3), radius: 2)
            page.closeSubpath()
            context.addPath(page)
            context.setFillColor(Theme.fileFace.cgColor)
            context.fillPath()
            let corner = CGMutablePath()
            corner.move(to: CGPoint(x: 21, y: 3))
            corner.addLine(to: CGPoint(x: 21, y: 10))
            corner.addArc(tangent1End: CGPoint(x: 21, y: 12), tangent2End: CGPoint(x: 23, y: 12), radius: 2)
            corner.addLine(to: CGPoint(x: 30, y: 12))
            corner.closeSubpath()
            context.addPath(corner)
            context.setFillColor(Theme.fileBack.cgColor)
            context.fillPath()
        }
        context.restoreGState()
    }
}
