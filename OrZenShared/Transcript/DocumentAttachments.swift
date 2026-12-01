#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

// What `DocumentText` puts in the text for its pictures and, on the phone, its tables: AppKit
// draws a picture through its attachment's cell, UIKit through the attachment itself.

#if os(macOS)
/// A picture in a line of the text (`DocumentPicture`).
final class PictureCell: NSTextAttachmentCell, @unchecked Sendable {
    let picture: DocumentPicture

    init(_ picture: DocumentPicture) {
        self.picture = picture
        super.init(imageCell: nil)
    }
    required init(coder: NSCoder) { fatalError() }

    override func cellFrame(for container: NSTextContainer, proposedLineFragment fragment: NSRect, glyphPosition position: NSPoint, characterIndex: Int) -> NSRect {
        picture.frame(room: container.size.width)
    }

    override func draw(withFrame frame: NSRect, in view: NSView?, characterIndex: Int, layoutManager: NSLayoutManager) {
        if picture.failed { return picture.words.draw(in: frame) }
        guard let shown = picture.shown else { return }
        NSGraphicsContext.saveGraphicsState()
        NSBezierPath(roundedRect: frame, xRadius: picture.corner, yRadius: picture.corner).addClip()
        shown.draw(in: frame, from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: [.interpolation: NSImageInterpolation.high])
        NSGraphicsContext.restoreGraphicsState()
    }

    override func draw(withFrame frame: NSRect, in view: NSView?) {
        guard let layout = (view as? NSTextView)?.layoutManager else { return }
        draw(withFrame: frame, in: view, characterIndex: 0, layoutManager: layout)
    }
}
#else
/// A picture in a line of the text (`DocumentPicture`).
final class PictureAttachment: NSTextAttachment {
    let picture: DocumentPicture
    private var drawn: (size: CGSize, source: UIImage?, image: UIImage)?

    init(_ picture: DocumentPicture) {
        self.picture = picture
        super.init(data: nil, ofType: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func attachmentBounds(for container: NSTextContainer?, proposedLineFragment fragment: CGRect, glyphPosition position: CGPoint, characterIndex: Int) -> CGRect {
        picture.frame(room: container?.size.width ?? fragment.width)
    }

    /// Rounded, or the words it was to show, once for each size it takes.
    override func image(forBounds bounds: CGRect, textContainer: NSTextContainer?, characterIndex: Int) -> UIImage? {
        if let drawn, drawn.size == bounds.size, drawn.source === picture.shown { return drawn.image }
        let shown = picture.shown, failed = picture.failed, words = picture.words, corner = picture.corner
        let image = UIGraphicsImageRenderer(size: bounds.size).image { _ in
            let frame = CGRect(origin: .zero, size: bounds.size)
            if failed { return words.draw(in: frame) }
            UIBezierPath(roundedRect: frame, cornerRadius: corner).addClip()
            shown?.draw(in: frame)
        }
        drawn = (bounds.size, shown, image)
        return image
    }
}

/// Keeps a table's place in the text: a line as wide as the page and as tall as the table, under
/// the view that shows it (`DocumentTable`).
final class TableSpace: NSTextAttachment {
    let alignments: [TableAlignment]
    let header: [[InlineRun]]
    let rows: [[[InlineRun]]]
    private var kept: (width: CGFloat, layout: TableLayout)?

    init(alignments: [TableAlignment], header: [[InlineRun]], rows: [[[InlineRun]]]) {
        self.alignments = alignments
        self.header = header
        self.rows = rows
        super.init(data: nil, ofType: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    func layout(width: CGFloat) -> TableLayout {
        if let kept, kept.width == width { return kept.layout }
        let layout = TableLayout.make(alignments: alignments, header: header, rows: rows, width: width, measurer: TextMeasurer())
        kept = (width, layout)
        return layout
    }

    override func attachmentBounds(for container: NSTextContainer?, proposedLineFragment fragment: CGRect, glyphPosition position: CGPoint, characterIndex: Int) -> CGRect {
        let width = container?.size.width ?? fragment.width
        return CGRect(x: 0, y: 0, width: width, height: layout(width: width).height)
    }

    override func image(forBounds bounds: CGRect, textContainer: NSTextContainer?, characterIndex: Int) -> UIImage? { UIImage() }
}
#endif
