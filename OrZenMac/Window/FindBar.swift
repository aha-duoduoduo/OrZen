import AppKit

/// Finds words in the open conversation, floating over its top under the title: the count of
/// matches and which one is shown, buttons to the one before and after. Return goes to the next,
/// Shift-Return to the one before, Escape closes it.
@MainActor
final class FindBar: NSView, NSTextFieldDelegate {
    var onQuery: ((String) -> Void)?
    var onMove: ((Int) -> Void)?
    var onClose: (() -> Void)?

    static var size: CGSize { CGSize(width: 380, height: max(36, ceil(Theme.uiSize * 1.5) + 14)) }

    private let glass = NSGlassEffectView()
    private let box = FlippedView()
    private let icon = SymbolView(symbol: "magnifyingglass", size: 12, color: Theme.t3)
    private let field = NSTextField()
    private let count = NSTextField(labelWithString: "")
    private let previous = IconButton(symbol: "chevron.up", size: 11, weight: .semibold, color: Theme.t2)
    private let next = IconButton(symbol: "chevron.down", size: 11, weight: .semibold, color: Theme.t2)
    private let close = IconButton(symbol: "xmark", size: 10, weight: .semibold, color: Theme.t3)

    override init(frame: NSRect) {
        super.init(frame: frame)
        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.font = Theme.ui()
        field.placeholderString = String(localized: "在这个对话里查找")
        field.cell?.isScrollable = true
        field.cell?.wraps = false
        field.delegate = self
        field.setAccessibilityLabel(String(localized: "在这个对话里查找"))
        count.font = .monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular)
        count.textColor = Theme.t3
        count.alignment = .right
        previous.toolTip = String(localized: "上一个（⇧⌘G）")
        next.toolTip = String(localized: "下一个（⌘G）")
        close.toolTip = String(localized: "关闭（Esc）")
        previous.setAccessibilityLabel(String(localized: "上一个"))
        next.setAccessibilityLabel(String(localized: "下一个"))
        close.setAccessibilityLabel(String(localized: "关闭查找"))
        previous.action = { [weak self] in self?.onMove?(-1) }
        next.action = { [weak self] in self?.onMove?(1) }
        close.action = { [weak self] in self?.onClose?() }
        for view in [icon, field, count, previous, next, close] as [NSView] { box.addSubview(view) }
        glass.cornerRadius = Self.size.height / 2
        glass.tintColor = Theme.groundTint
        glass.contentView = box
        addSubview(glass)
        NotificationCenter.default.addObserver(self, selector: #selector(fontScaleChanged), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    @objc private func fontScaleChanged() {
        field.font = Theme.ui()
        count.font = .monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular)
        glass.cornerRadius = Self.size.height / 2
        needsLayout = true
    }

    override var isFlipped: Bool { true }

    func focus() {
        window?.makeFirstResponder(field)
        field.currentEditor()?.selectAll(nil)
    }

    var query: String {
        get { field.stringValue }
        set { field.stringValue = newValue }
    }

    func show(count matches: Int, current: Int) {
        count.stringValue = field.stringValue.isEmpty ? "" : matches == 0 ? String(localized: "没有找到") : "\(current + 1)/\(matches)"
        // Always in their place, so the count does not move; faint when there is nowhere to go.
        for button in [previous, next] { button.alphaValue = matches > 1 ? 1 : 0.3 }
        needsLayout = true
    }

    override func layout() {
        super.layout()
        glass.frame = bounds
        let height = bounds.height
        icon.frame = CGRect(x: 14, y: (height - 16) / 2, width: icon.fittingWidth, height: 16)
        close.frame = CGRect(x: bounds.width - 8 - 24, y: (height - 24) / 2, width: 24, height: 24)
        next.frame = close.frame.offsetBy(dx: -26, dy: 0)
        previous.frame = next.frame.offsetBy(dx: -24, dy: 0)
        let countRight = previous.frame.minX - 6
        let countHeight = max(16, ceil(count.intrinsicContentSize.height))
        count.frame = CGRect(x: countRight - 64, y: floor((height - countHeight) / 2), width: 64, height: countHeight)
        let fieldHeight = field.intrinsicContentSize.height
        let fieldX = icon.frame.maxX + 8 - 2
        field.frame = CGRect(x: fieldX, y: floor((height - fieldHeight) / 2), width: max(0, count.frame.minX - 6 - fieldX), height: fieldHeight)
    }

    func controlTextDidChange(_ notification: Notification) {
        // Pinyin being composed is not the query yet.
        if (field.currentEditor() as? NSTextView)?.hasMarkedText() == true { return }
        onQuery?(field.stringValue)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(NSResponder.insertNewline(_:)):
            onMove?(NSApp.currentEvent?.modifierFlags.contains(.shift) == true ? -1 : 1)
        case #selector(NSResponder.cancelOperation(_:)): onClose?()
        default: return false
        }
        return true
    }
}
