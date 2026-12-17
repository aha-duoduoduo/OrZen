#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

#if os(macOS)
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

final class PreviewedTable {
    let words: TableWords
    private let alignments: [TableAlignment]
    private let header: [[InlineRun]]
    private let rows: [[[InlineRun]]]

    init(alignments: [TableAlignment], header: [[InlineRun]], rows: [[[InlineRun]]]) {
        self.alignments = alignments
        self.header = header
        self.rows = rows
        words = TableWords(header: header, rows: rows)
    }

    func layout(width: CGFloat) -> TableLayout {
        TableLayout.make(alignments: alignments, header: header, rows: rows, width: width, measurer: TextMeasurer())
    }
}
#endif
