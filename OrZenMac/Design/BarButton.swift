import AppKit

final class BarButton: PressView {
    static let size = CGSize(width: 36, height: 32)
    var isOn = false {
        didSet {
            guard isOn != oldValue else { return }
            setAccessibilityValue(isOn ? 1 : 0)
            needsDisplay = true
        }
    }
    var lift: CGFloat = 0
    var badged = false {
        didSet { if badged != oldValue { needsDisplay = true } }
    }
    private var mark: (NSColor) -> NSImage?

    private var symbolSize: CGFloat = 15
    private var weight: NSFont.Weight = .regular

    init(symbol: String, label: String, help: String, symbolSize: CGFloat = 15, weight: NSFont.Weight = .regular) {
        mark = { Symbol.image(symbol, size: symbolSize, weight: weight, color: $0) }
        self.symbolSize = symbolSize
        self.weight = weight
        super.init(frame: .zero)
        toolTip = help
        setAccessibilityLabel(label)
    }

    init(image: @escaping (NSColor) -> NSImage, label: String, help: String) {
        mark = image
        super.init(frame: .zero)
        toolTip = help
        setAccessibilityLabel(label)
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(symbol: String, label: String) {
        let size = symbolSize, weight = weight
        mark = { Symbol.image(symbol, size: size, weight: weight, color: $0) }
        setAccessibilityLabel(label)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        if hovering || isOn {
            (isOn ? (hovering ? Theme.pick : Theme.sel) : Theme.hover).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: Theme.fillRadius(bounds.height), yRadius: Theme.fillRadius(bounds.height)).fill()
        }
        if let image = mark(hovering || isOn ? Theme.t1 : Theme.t2) {
            Symbol.draw(image, centeredIn: bounds.offsetBy(dx: 0, dy: -lift))
        }
        if badged {
            Theme.warm.setFill()
            NSBezierPath(ovalIn: Self.badge(in: bounds, flipped: isFlipped)).fill()
        }
    }

    static func badge(in bounds: CGRect, flipped: Bool) -> CGRect {
        CGRect(x: bounds.maxX - 9, y: flipped ? bounds.minY + 4 : bounds.maxY - 9, width: 5, height: 5)
    }

}
