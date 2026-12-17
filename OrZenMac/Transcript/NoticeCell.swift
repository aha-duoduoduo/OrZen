import AppKit
import OrZenKit

final class NoticeCell: TranscriptCell {
    private let glyph = GlyphView()
    private let label = NSTextField(wrappingLabelWithString: "")
    private let retry = MenuButton()
    var onRetry: (() -> Void)?
    var onCancelResume: ((String) -> Void)?
    var modelMenu: (() -> NSMenu)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        label.maximumNumberOfLines = Int(NoticeMetrics.maxLines)
        label.lineBreakMode = .byTruncatingTail
        label.cell?.truncatesLastVisibleLine = true
        label.isSelectable = true
        retry.filled = true
        for view in [glyph, label, retry] as [NSView] { addSubview(view) }
    }
    required init?(coder: NSCoder) { fatalError() }

    private var indent: CGFloat = 0

    func configure(_ notice: Notice, text: NSAttributedString) {
        glyph.glyph = .failed
        glyph.isHidden = notice.tone != .failure
        indent = NoticeMetrics.indent(notice)
        label.attributedStringValue = text
        retry.isHidden = !notice.retry && notice.resume == nil
        // Sent again to a model that cannot be used, it would only fail again.
        if let task = notice.resume {
            retry.icon = "xmark"
            retry.text = String(localized: "取消")
            retry.action = { [weak self] in self?.onCancelResume?(task) }
            retry.makeMenu = nil
        } else if notice.failureClass == "model" {
            retry.icon = "arrow.left.arrow.right"
            retry.text = String(localized: "换模型")
            retry.action = nil
            retry.makeMenu = { [weak self] in self?.modelMenu?() ?? NSMenu() }
        } else {
            retry.icon = "arrow.clockwise"
            retry.text = String(localized: "重试")
            retry.action = { [weak self] in self?.onRetry?() }
            retry.makeMenu = nil
        }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        let line = Theme.metaLine
        let size = Theme.iconSize
        let top = column.minY + (retry.isHidden ? 0 : NoticeMetrics.buttonRoom)
        glyph.frame = CGRect(x: column.minX + (Theme.stepIcon - size) / 2, y: top + (line - size) / 2, width: size, height: size)
        let x = column.minX + indent
        let room = column.maxX - x - (retry.isHidden ? 0 : NoticeMetrics.button)
        label.frame = CGRect(x: x - 2, y: top, width: max(0, room) + 4, height: column.maxY - top)
        let width = retry.fittingWidth
        let textEnd = x + ceil(label.attributedStringValue.size().width)
        let right = textEnd + 10 + width <= column.maxX + 6 ? textEnd + 10 : column.maxX - width + 6
        retry.frame = CGRect(x: right, y: top + (line - MenuButton.height) / 2, width: width, height: MenuButton.height)
    }
}
