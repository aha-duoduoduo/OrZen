import AppKit

/// Over the composer while a message is being edited: what sending does, by its name (the turns
/// it goes back over fold as rewound, in sight), and a way out.
final class EditBanner: NSView {
    static let height: CGFloat = 30
    var target: MessageTarget?
    var onCancel: (() -> Void)?
    private var label: NSAttributedString { LineText.string(String(localized: "编辑后重来"), font: Theme.meta(), color: Theme.t2) }
    private let cancel = NSButton()

    override init(frame: NSRect) {
        super.init(frame: frame)
        cancel.isBordered = false
        cancel.target = self
        cancel.action = #selector(cancelEditing)
        addSubview(cancel)
        setFont()
        NotificationCenter.default.addObserver(self, selector: #selector(setFont), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func setFont() {
        cancel.attributedTitle = LineText.string(String(localized: "取消"), font: Theme.meta(.medium), color: Theme.t1)
        needsLayout = true
        needsDisplay = true
    }

    override var isFlipped: Bool { true }

    override func layout() {
        super.layout()
        // As wide as its word, which is longer in English.
        let width = ceil(cancel.attributedTitle.size().width) + 8
        cancel.frame = CGRect(x: bounds.width - 14 - width, y: 6, width: width, height: bounds.height - 6)
    }

    override func draw(_ dirtyRect: NSRect) {
        LineText.draw(label, in: CGRect(x: 14, y: 6, width: cancel.frame.minX - 8 - 14, height: bounds.height - 6))
    }

    @objc private func cancelEditing() { onCancel?() }
}
