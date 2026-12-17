import AppKit
import OrZenKit

/// One line of text drawn straight into a view: cut off with an ellipsis, centered on its own
/// line box like a SwiftUI `Text` in an `HStack`.
enum LineText {
    static func string(_ text: String, font: NSFont, color: NSColor) -> NSAttributedString {
        NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: truncating])
    }

    /// Never changed once made.
    nonisolated(unsafe) private static let truncating: NSParagraphStyle = {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byTruncatingTail
        return paragraph
    }()

    @MainActor static func width(_ string: NSAttributedString) -> CGFloat {
        let key = Measure(string: string, width: nil)
        if let width = measured[key] { return width }
        return remember(string.size().width, for: key)
    }

    @MainActor @discardableResult
    static func draw(_ string: NSAttributedString, width: CGFloat? = nil, in rect: CGRect, scale: CGFloat = 2) -> CGFloat {
        let key = Measure(string: string, width: rect.width)
        let height = measured[key]
            ?? remember(string.boundingRect(with: CGSize(width: rect.width, height: 1000), options: [.usesLineFragmentOrigin]).height, for: key)
        let top = ((rect.height - height) / 2 * scale).rounded() / scale
        let box = CGRect(x: rect.minX, y: rect.minY + top, width: rect.width, height: ceil(height))
        fitted(string, to: rect.width, key: key).draw(with: box, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
        return min(rect.width, width ?? self.width(string))
    }

    @MainActor
    static func draw(_ string: NSAttributedString, in rect: CGRect, scale: CGFloat = 2, look: (Int) -> (shown: CGFloat, blur: CGFloat)) {
        guard let context = NSGraphicsContext.current?.cgContext, string.length > 0 else { return }
        let key = Measure(string: string, width: rect.width)
        let height = measured[key]
            ?? remember(string.boundingRect(with: CGSize(width: rect.width, height: 1000), options: [.usesLineFragmentOrigin]).height, for: key)
        let top = ((rect.height - height) / 2 * scale).rounded() / scale
        context.saveGState()
        context.clip(to: rect.insetBy(dx: -6, dy: -6))
        BlurredLine.draw(fitted(string, to: rect.width, key: key), at: CGPoint(x: rect.minX, y: rect.minY + top), height: ceil(height), in: context,
                         base: abs(context.ctm.a), look: look)
        context.restoreGState()
    }

    /// Cut to the width with an ellipsis as AppKit cuts, but never just after a comma, a stop or a
    /// space: their own blank and the ellipsis's left a hole (“工具，  …”). Kept, as measures are.
    @MainActor private static func fitted(_ string: NSAttributedString, to width: CGFloat, key: Measure) -> NSAttributedString {
        guard width > 0, string.length > 1, self.width(string) > width + 0.5 else { return string }
        if let cut = cuts[key] { return cut }
        let ellipsis = NSAttributedString(string: "…", attributes: string.attributes(at: string.length - 1, effectiveRange: nil))
        // Half a point to spare: drawing measures a hair wider than the line does.
        let room = width - self.width(ellipsis) - 0.5
        let line = CTLineCreateWithAttributedString(string)
        var end = max(0, CTLineGetStringIndexForPosition(line, CGPoint(x: room, y: 0)))
        while end > 0, CTLineGetOffsetForStringIndex(line, end, nil) > room { end -= 1 }
        let text = string.string as NSString
        while end > 0, Self.loose.contains(text.character(at: end - 1)) { end -= 1 }
        let cut = NSMutableAttributedString(attributedString: string.attributedSubstring(from: NSRange(location: 0, length: end)))
        cut.append(ellipsis)
        if cuts.count >= 2000 { cuts.removeAll(keepingCapacity: true) }
        cuts[Measure(string: key.string.copy() as? NSAttributedString ?? key.string, width: key.width)] = cut
        return cut
    }

    private static let loose: Set<unichar> = Set("，。、；：！？,.;:!? \u{3000}·…".utf16)
    @MainActor private static var cuts: [Measure: NSAttributedString] = [:]

    /// The same few strings are drawn again and again (a row redrawn for the pointer or the
    /// selection), and measuring one sets its type as drawing it does: measured once, kept.
    private struct Measure: Hashable {
        var string: NSAttributedString
        var width: CGFloat?
    }
    @MainActor private static var measured: [Measure: CGFloat] = [:]

    @MainActor private static func remember(_ value: CGFloat, for key: Measure) -> CGFloat {
        if measured.count >= 2000 { measured.removeAll(keepingCapacity: true) }
        measured[Measure(string: key.string.copy() as? NSAttributedString ?? key.string, width: key.width)] = value
        return value
    }
}

@MainActor
enum Symbol {
    private static var cache: [String: NSImage] = [:]

    static func image(_ name: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor) -> NSImage? {
        let key = "\(name)|\(size)|\(weight.rawValue)|\(ObjectIdentifier(color))|\(NSAppearance.currentDrawing().name.rawValue)"
        if let image = cache[key] { return image }
        let configuration = NSImage.SymbolConfiguration(pointSize: size, weight: weight)
        guard let symbol = NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(configuration) else { return nil }
        let image = NSImage(size: symbol.size, flipped: false) { rect in
            symbol.draw(in: rect)
            color.set()
            rect.fill(using: .sourceIn)
            return true
        }
        cache[key] = image
        return image
    }

    /// On whole pixels: a symbol's picture is a whole number of points, but centered it often
    /// started half a point in (the gear, 17 wide in a 28-point box), and on a screen at 1x it came
    /// out blurred beside sharp ones (the user's, on macOS 26, 2026-12-07).
    static func draw(_ image: NSImage, centeredIn rect: CGRect) {
        let size = image.size
        var origin = CGPoint(x: rect.midX - size.width / 2, y: rect.midY - size.height / 2)
        if let context = NSGraphicsContext.current?.cgContext {
            let device = context.convertToDeviceSpace(origin)
            origin = context.convertToUserSpace(CGPoint(x: device.x.rounded(), y: device.y.rounded()))
        }
        image.draw(in: CGRect(origin: origin, size: size))
    }
}

extension NSView {
    func liftOnLight(_ outline: CGPath) {
        let light = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .aqua
        layer?.shadowPath = outline
        layer?.shadowColor = NSColor.black.cgColor
        layer?.shadowOpacity = light ? 0.12 : 0
        layer?.shadowRadius = 3
        layer?.shadowOffset = CGSize(width: 0, height: -1)
    }
}

class HoverView: NSView {
    private(set) var hovering = false
    private var pointerArea: NSTrackingArea?

    override var isFlipped: Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if pointerArea == nil {
            let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self)
            addTrackingArea(area)
            pointerArea = area
        }
        guard let window else { return setHovering(false) }
        let point = convert(window.mouseLocationOutsideOfEventStream, from: nil)
        setHovering(window.isVisible && bounds.intersection(visibleRect).contains(point))
    }

    override func mouseEntered(with event: NSEvent) { setHovering(true) }
    override func mouseExited(with event: NSEvent) { setHovering(false) }

    func setHovering(_ value: Bool) {
        guard value != hovering else { return }
        hovering = value
        hoverChanged()
    }

    func hoverChanged() { needsDisplay = true }
}

class PressView: HoverView {
    var action: (() -> Void)?
    var pressArea: CGRect { bounds }
    var canPress: Bool { true }

    func press() { action?() }

    override func mouseDown(with event: NSEvent) {}
    override func mouseUp(with event: NSEvent) {
        guard canPress, pressArea.contains(convert(event.locationInWindow, from: nil)) else { return }
        press()
    }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityPerformPress() -> Bool {
        guard canPress else { return false }
        press()
        return true
    }
}

final class SymbolView: NSView {
    private let symbol: String
    private let size: CGFloat
    private let color: NSColor

    init(symbol: String, size: CGFloat, color: NSColor) {
        self.symbol = symbol
        self.size = size
        self.color = color
        super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { fatalError() }

    var fittingWidth: CGFloat { ceil(Symbol.image(symbol, size: size, color: color)?.size.width ?? size) }

    override func draw(_ dirtyRect: NSRect) {
        if let image = Symbol.image(symbol, size: size, color: color) { Symbol.draw(image, centeredIn: bounds) }
    }
}

final class RoundButton: PressView {
    var symbol = "arrow.up" { didSet { if symbol != oldValue { needsDisplay = true } } }
    var title: String? { didSet { if title != oldValue { needsDisplay = true } } }
    func width(height: CGFloat) -> CGFloat {
        guard let title else { return height }
        return max(height, ceil((title as NSString).size(withAttributes: [.font: Theme.ui(.semibold)]).width) + 24)
    }
    var symbolSize: CGFloat = 13 { didSet { if symbolSize != oldValue { needsDisplay = true } } }
    var solid = false { didSet { if solid != oldValue { needsDisplay = true } } }
    var isEnabled = true { didSet { if isEnabled != oldValue { alphaValue = isEnabled ? 1 : 0.5 } } }
    var label = "" { didSet { if label != oldValue { setAccessibilityLabel(label) } } }

    override func draw(_ dirtyRect: NSRect) {
        (solid ? Theme.solid : Theme.sel).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: bounds.height / 2, yRadius: bounds.height / 2).fill()
        if let title {
            let words = NSAttributedString(string: title, attributes: [.font: Theme.ui(.semibold), .foregroundColor: solid ? Theme.solidInk : Theme.t3])
            let size = words.size()
            words.draw(at: CGPoint(x: (bounds.width - size.width) / 2, y: (bounds.height - size.height) / 2))
        } else if let image = Symbol.image(symbol, size: Theme.scaled(symbolSize), weight: .bold, color: solid ? Theme.solidInk : Theme.t3) {
            Symbol.draw(image, centeredIn: bounds)
        }
    }

    override var canPress: Bool { isEnabled }
    override func isAccessibilityEnabled() -> Bool { isEnabled }
    override func hoverChanged() {}
}

final class ScaledLabel: NSTextField {
    var scaledFont: (() -> NSFont)? {
        didSet {
            if oldValue == nil {
                NotificationCenter.default.addObserver(self, selector: #selector(setFont), name: FontScale.didChangeNotification, object: nil)
            }
            setFont()
        }
    }

    @objc private func setFont() {
        font = scaledFont?()
        superview?.needsLayout = true
    }
}

final class MenuButton: HoverView {
    var icon: String? { didSet { if icon != oldValue { changed() } } }
    var mark: LogoMark? { didSet { if mark?.mask !== oldValue?.mask { changed() } } }
    var text = "" { didSet { if text != oldValue { changed() } } }
    /// Quieter text after the main one, such as the reasoning effort after the model.
    var detail = "" { didSet { if detail != oldValue { changed() } } }
    var strong = false { didSet { if strong != oldValue { changed() } } }
    var filled = false { didSet { if filled != oldValue { changed() } } }
    var warning = false { didSet { if warning != oldValue { changed() } } }
    var isEnabled = true { didSet { if isEnabled != oldValue { alphaValue = isEnabled ? 1 : 0.5 } } }
    var opensMenu = true { didSet { if opensMenu != oldValue { changed() } } }
    var makeMenu: (() -> NSMenu)?
    var action: (() -> Void)?

    static let height: CGFloat = 24
    private static let padding: CGFloat = 6
    private var title = NSAttributedString()
    private var titleWidth: CGFloat = 0

    override init(frame: NSRect) {
        super.init(frame: frame)
        NotificationCenter.default.addObserver(self, selector: #selector(changed), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    private var lit: Bool { hovering && opensMenu && isEnabled }
    private var iconColor: NSColor { warning ? Theme.warm : lit || filled || strong ? Theme.t2 : Theme.t3 }
    private var iconImage: NSImage? { icon.flatMap { Symbol.image($0, size: Theme.symbolBeside, color: iconColor) } }
    private var iconWidth: CGFloat? { mark.map { ceil($0.size.width) } ?? iconImage.map { ceil($0.size.width) } }

    private(set) var fittingWidth: CGFloat = 0
    private var symbolOnly: Bool { text.isEmpty && detail.isEmpty }

    override func draw(_ dirtyRect: NSRect) {
        if filled || lit {
            (filled ? (lit ? Theme.pick : Theme.sel) : Theme.hover).setFill()
            NSBezierPath(roundedRect: bounds, xRadius: Theme.fillRadius(bounds.height), yRadius: Theme.fillRadius(bounds.height)).fill()
        }
        var x = Self.padding
        if let iconWidth {
            // A symbol alone stands in the middle of its box.
            if symbolOnly { x = (bounds.width - iconWidth) / 2 }
            let box = CGRect(x: x, y: 0, width: iconWidth, height: bounds.height)
            if let mark { mark.draw(centeredIn: box, color: iconColor) } else if let iconImage { Symbol.draw(iconImage, centeredIn: box) }
            x += iconWidth + 5
        }
        let shown = lit ? brightTitle : title
        x += LineText.draw(shown, width: titleWidth, in: CGRect(x: x, y: 0, width: max(0, bounds.width - x - Self.padding), height: bounds.height))
        if detailWidth > 0, x + 5 < bounds.width - Self.padding {
            LineText.draw(detailTitle, width: detailWidth, in: CGRect(x: x + 5, y: 0, width: max(0, bounds.width - x - 5 - Self.padding), height: bounds.height))
        }
    }

    private var brightTitle = NSAttributedString()
    private var detailTitle = NSAttributedString()
    private var detailWidth: CGFloat = 0

    @objc private func changed() {
        let font = Theme.meta(strong ? .medium : .regular)
        title = LineText.string(text, font: font, color: warning ? Theme.warm : filled ? Theme.t1 : strong ? Theme.t2 : Theme.t3)
        brightTitle = LineText.string(text, font: font, color: warning ? Theme.warm : Theme.t1)
        titleWidth = LineText.width(title)
        detailTitle = LineText.string(detail, font: Theme.meta(), color: Theme.t3)
        detailWidth = detail.isEmpty ? 0 : LineText.width(detailTitle)
        var width = Self.padding * 2 + titleWidth
        if let iconWidth { width += iconWidth + (symbolOnly ? 0 : 5) }
        if detailWidth > 0 { width += 5 + detailWidth }
        fittingWidth = ceil(width)
        needsDisplay = true
        superview?.needsLayout = true
        setAccessibilityLabel(detail.isEmpty ? text : "\(text) \(detail)")
    }

    override func resetCursorRects() {
        if opensMenu && isEnabled { addCursorRect(bounds, cursor: .pointingHand) }
    }

    override func mouseDown(with event: NSEvent) { open() }

    private func open() {
        guard isEnabled, opensMenu else { return }
        if let action { return action() }
        guard let menu = makeMenu?() else { return }
        // A button in the lower half of the window (the composer's foot) opens its menu upward,
        // whole, above it: dropped below, the screen's edge cut it off. One higher up drops down.
        let lower = window.map { convert(bounds, to: nil).midY < $0.contentLayoutRect.midY } ?? false
        if lower {
            // Its foot 4 above the button; no item placed at the pointer, so none lights up.
            menu.popUp(positioning: nil, at: NSPoint(x: 0, y: -4 - menu.size.height), in: self)
        } else {
            menu.popUp(positioning: nil, at: NSPoint(x: 0, y: bounds.maxY + 4), in: self)
        }
    }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { action != nil ? .button : opensMenu ? .popUpButton : .staticText }
    override func accessibilityValue() -> Any? { opensMenu ? nil : text }
    override func accessibilityPerformPress() -> Bool {
        guard isEnabled, opensMenu else { return false }
        DispatchQueue.main.async { [weak self] in self?.open() }
        return true
    }
}

final class ActionItem: NSMenuItem {
    private let handler: () -> Void

    init(_ title: String, checked: Bool = false, handler: @escaping () -> Void) {
        self.handler = handler
        super.init(title: title, action: #selector(run), keyEquivalent: "")
        target = self
        state = checked ? .on : .off
    }
    required init(coder: NSCoder) { fatalError() }

    @objc private func run() { handler() }
}

final class MenuRule: NSView {
    private let inset: CGFloat

    static func item(inset: CGFloat) -> NSMenuItem {
        let item = NSMenuItem()
        item.view = MenuRule(inset: inset)
        item.isEnabled = false
        return item
    }

    private init(inset: CGFloat) {
        self.inset = inset
        // Narrow at first so it never widens the menu; the menu gives it its own width.
        super.init(frame: CGRect(x: 0, y: 0, width: inset * 2, height: 11))
        autoresizingMask = .width
    }
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        // The system's line in a menu is a little stronger than the separator color drawn plainly:
        // 14% over the dark menu against 12% (measured 2026-11-30).
        let color = NSColor.separatorColor.usingColorSpace(.sRGB) ?? .separatorColor
        color.withAlphaComponent(color.alphaComponent * 1.17).setFill()
        let scale = window?.backingScaleFactor ?? 2
        let y = ((bounds.midY - 0.5) * scale).rounded() / scale
        CGRect(x: inset, y: y, width: max(0, bounds.width - inset * 2), height: 1).fill()
    }
}

extension NSMenuItem {
    static func header(_ title: String) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.attributedTitle = LineText.string(title, font: Theme.meta(.medium), color: Theme.t3)
        item.isEnabled = false
        return item
    }
}

final class FlippedView: NSView {
    override var isFlipped: Bool { true }
}

final class UsageRingView: NSView {
    var inner: Double? { didSet { if inner != oldValue { needsDisplay = true } } }
    var outer: Double? { didSet { if outer != oldValue { needsDisplay = true } } }
    var emphasized = false { didSet { if emphasized != oldValue { needsDisplay = true } } }

    override var isFlipped: Bool { true }

    func show(_ windows: [LimitWindow]) {
        (inner, outer) = UsageRings.shares(windows)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        UsageRings.draw(inner: inner, outer: outer, in: bounds, context: context, track: Theme.track.cgColor,
                        fill: (emphasized ? Theme.t1 : Theme.t2).cgColor, fail: Theme.fail.cgColor)
    }
}

final class FillView: NSView {
    var fill: NSColor { didSet { if fill != oldValue { needsDisplay = true } } }
    var radius: CGFloat { didSet { if radius != oldValue { needsDisplay = true } } }
    var clickThrough = false

    init(fill: NSColor = .clear, radius: CGFloat = 0) {
        self.fill = fill
        self.radius = radius
        super.init(frame: .zero)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override var wantsUpdateLayer: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { clickThrough ? nil : super.hitTest(point) }

    override func updateLayer() {
        layer?.cornerRadius = radius
        layer?.cornerCurve = .continuous
        layer?.backgroundColor = fill.cgColor
    }
}

final class ChevronView: NSView {
    static var size: CGFloat { max(12, (12 * Theme.fontScale).rounded()) }
    private var drawnSize: CGFloat = 0
    private let shape = CALayer()
    private var open = false

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.addSublayer(shape)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func setOpen(_ value: Bool, animated: Bool) {
        guard value != open || shape.contents == nil || drawnSize != Self.size else { return }
        open = value
        CATransaction.begin()
        CATransaction.setDisableActions(!animated)
        CATransaction.setAnimationDuration(0.2)
        shape.setAffineTransform(CGAffineTransform(rotationAngle: open ? .pi / 2 : 0))
        CATransaction.commit()
        refresh()
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        shape.bounds = bounds
        shape.position = CGPoint(x: bounds.midX, y: bounds.midY)
        CATransaction.commit()
        if drawnSize != Self.size, shape.contents != nil { refresh() }
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refresh()
    }

    private func refresh() {
        drawnSize = Self.size
        effectiveAppearance.performAsCurrentDrawingAppearance {
            let image = Symbol.image("chevron.right", size: 8.5 * Self.size / 12, weight: .semibold, color: Theme.t3)
            shape.contents = image
            shape.contentsGravity = .center
            shape.contentsScale = window?.backingScaleFactor ?? 2
        }
    }
}
