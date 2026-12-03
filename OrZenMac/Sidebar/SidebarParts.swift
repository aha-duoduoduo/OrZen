import AppKit
import SwiftUI

/// The rounded fill behind a conversation row: raised with a soft shadow when it is open, a
/// tint under the pointer.
enum RowBackground {
    enum State { case none, hover, picked, selected }

    static func draw(_ state: State, in rect: CGRect) {
        guard state != .none, let context = NSGraphicsContext.current?.cgContext else { return }
        // A fill under the pointer or a chosen thing's corner, as anywhere: the panel's own,
        // concentric with the window's, would leave nothing for the 8 a row stands in from it.
        let radius = Theme.fillRadius(rect.height)
        let path = RoundedRectangle(cornerRadius: radius, style: .continuous).path(in: rect).cgPath
        context.saveGState()
        if state == .selected {
            // The shadow's offset is in the screen's space: down, whichever way the view is flipped.
            context.setShadow(offset: CGSize(width: 0, height: -1), blur: 2, color: NSColor.black.withAlphaComponent(0.3).cgColor)
        }
        context.addPath(path)
        context.setFillColor((state == .selected ? Theme.pick : Theme.hover).cgColor)
        context.fillPath()
        context.restoreGState()
        // Picked with the open one: outlined, so it reads apart from the open one's raised fill.
        if state == .picked {
            context.addPath(RoundedRectangle(cornerRadius: radius - 0.5, style: .continuous).path(in: rect.insetBy(dx: 0.5, dy: 0.5)).cgPath)
            context.setStrokeColor(Theme.pickedEdge.cgColor)
            context.setLineWidth(1)
            context.strokePath()
        }
    }
}

/// A symbol that acts as a button: a project's plus, the settings at the sidebar foot.
final class IconButton: PressView {
    private var image: NSImage?
    private var shown: (symbol: String, color: NSColor)
    private let size: () -> CGFloat
    private let weight: NSFont.Weight
    /// Pressed by the first click into a window that is not the key one, as the row it sits in is.
    var takesFirstClick = false

    /// `size` is asked for again at another text size.
    init(symbol: String, size: @escaping @autoclosure () -> CGFloat, weight: NSFont.Weight = .regular, color: NSColor) {
        shown = (symbol, color)
        self.size = size
        self.weight = weight
        super.init(frame: .zero)
        remake()
        NotificationCenter.default.addObserver(self, selector: #selector(remake), name: FontScale.didChangeNotification, object: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// Another symbol or color, at the same size.
    func show(symbol: String, color: NSColor) {
        guard symbol != shown.symbol || color != shown.color else { return }
        shown = (symbol, color)
        remake()
    }

    @objc private func remake() {
        image = Symbol.image(shown.symbol, size: size(), weight: weight, color: shown.color)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        if let image { Symbol.draw(image, centeredIn: bounds) }
    }

    override func hitTest(_ point: NSPoint) -> NSView? { alphaValue < 0.5 ? nil : super.hitTest(point) }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { takesFirstClick }

    override func isAccessibilityElement() -> Bool { alphaValue > 0.5 }
}

/// A group's conversations as plain dots, ending where the conversations' own dots sit
/// (`SidebarModel.dots`): solid, told apart by color alone, a running one breathing; the ones
/// to notice first at the start. One each up to five; past five a sixth fades out at the end, as
/// if the row went on under a veil. Drawn by layers, so a breath costs no drawing.
final class CountDots: NSView {
    static let diameter = StateDot.groupDiameter
    private static let gap: CGFloat = 3

    private(set) var marks: [StateDot] = []
    private(set) var more = false
    private var dots: [StateDotLayer] = []
    private let veil = CAGradientLayer()

    override var isFlipped: Bool { true }
    override var wantsUpdateLayer: Bool { true }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        veil.colors = [NSColor.black.cgColor, NSColor.black.cgColor, NSColor.clear.cgColor]
        veil.startPoint = CGPoint(x: 0, y: 0.5)
        veil.endPoint = CGPoint(x: 1, y: 0.5)
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(_ tally: DotTally) {
        let next = SidebarModel.dots(tally)
        guard next.marks != marks || next.more != more else { return }
        (marks, more) = next
        while dots.count < places {
            let dot = StateDotLayer()
            layer?.addSublayer(dot)
            dots.append(dot)
        }
        needsDisplay = true
        needsLayout = true
    }

    private var places: Int { marks.count + (more ? 1 : 0) }

    /// The width of the dots, the fading one included.
    var width: CGFloat { places > 0 ? CGFloat(places) * (Self.diameter + Self.gap) - Self.gap : 0 }

    /// The dots, in the colors of the appearance the view is in.
    override func updateLayer() {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        effectiveAppearance.performAsCurrentDrawingAppearance {
            for (index, dot) in dots.enumerated() {
                dot.isHidden = index >= places
                guard !dot.isHidden else { continue }
                let mark = index < marks.count ? marks[index] : .done
                dot.show(mark, color: mark.color.cgColor, plain: true)
            }
        }
        CATransaction.commit()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window != nil { needsDisplay = true }
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        let y = (bounds.midY - Self.diameter / 2).rounded()
        var x = bounds.minX
        for dot in dots.prefix(places) {
            dot.frame = CGRect(x: x, y: y, width: Self.diameter, height: Self.diameter)
            x += Self.diameter + Self.gap
        }
        // From the middle of the last whole dot to the end, more and more of it fades away.
        veil.frame = bounds
        let from = bounds.width > 0 ? max(0, (bounds.width - Self.diameter * 1.5 - Self.gap) / bounds.width) : 0
        veil.locations = [0, NSNumber(value: Double(from)), 1]
        layer?.mask = more ? veil : nil
        CATransaction.commit()
    }

    override func isAccessibilityElement() -> Bool { false }
}

/// A small control coming and going under the pointer, in place of the dots: it grows out of
/// the size of the dot that sat where it is and fades in, and shrinks back into one as it goes,
/// eased, without a bounce. Its frame stays put; only its layer's look moves, and faded out it
/// takes no click (`alphaValue`).
enum Pop {
    /// A dot's size, as a share of the control's.
    private static let dot: CGFloat = 0.35

    static func show(_ view: NSView, delay: CFTimeInterval = 0) {
        view.wantsLayer = true
        guard let layer = view.layer else { return }
        let start = CACurrentMediaTime() + delay
        // Coming back while still going: from where it is.
        let current = layer.presentation()
        let grow = CABasicAnimation(keyPath: "transform")
        grow.fromValue = (current?.opacity ?? 0) > 0.05 ? current!.transform : scaled(view.bounds, dot)
        grow.toValue = CATransform3DIdentity
        grow.duration = 0.22
        grow.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1)
        grow.beginTime = start
        grow.fillMode = .backwards
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = current?.opacity ?? 0
        fade.toValue = 1
        fade.duration = 0.16
        fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
        fade.beginTime = start
        fade.fillMode = .backwards
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        view.alphaValue = 1
        layer.transform = CATransform3DIdentity
        layer.add(grow, forKey: "pop")
        layer.add(fade, forKey: "popFade")
        CATransaction.commit()
    }

    static func hide(_ view: NSView, animated: Bool = true) {
        view.wantsLayer = true
        guard let layer = view.layer else { return }
        let end = scaled(view.bounds, dot)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if animated {
            let shrink = CABasicAnimation(keyPath: "transform")
            shrink.fromValue = layer.presentation()?.transform ?? CATransform3DIdentity
            shrink.toValue = end
            shrink.duration = 0.16
            shrink.timingFunction = CAMediaTimingFunction(controlPoints: 0.4, 0, 0.6, 1)
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = layer.presentation()?.opacity ?? 1
            fade.toValue = 0
            fade.duration = 0.14
            fade.timingFunction = CAMediaTimingFunction(name: .easeIn)
            layer.add(shrink, forKey: "pop")
            layer.add(fade, forKey: "popFade")
        } else {
            layer.removeAnimation(forKey: "pop")
            layer.removeAnimation(forKey: "popFade")
        }
        view.alphaValue = 0
        layer.transform = end
        CATransaction.commit()
    }

    /// Scaled about the view's middle.
    private static func scaled(_ bounds: CGRect, _ scale: CGFloat) -> CATransform3D {
        var transform = CATransform3DMakeTranslation(bounds.midX, bounds.midY, 0)
        transform = CATransform3DScale(transform, scale, scale, 1)
        return CATransform3DTranslate(transform, -bounds.midX, -bounds.midY, 0)
    }
}

/// A row's name edited in place, as Finder renames: Return or leaving the field keeps what was
/// typed, Escape gives up. It is the drawn name made editable: no box, the same font and place,
/// only the caret and the words chosen show it is being edited.
final class RenameField: NSTextField, NSTextFieldDelegate {
    /// The name as typed when editing ends, `nil` when it was given up.
    var onEnd: ((String?) -> Void)?
    private var cancelled = false

    init(font: NSFont, label: String) {
        super.init(frame: .zero)
        isBordered = false
        drawsBackground = false
        focusRingType = .none
        self.font = font
        textColor = Theme.t1
        cell?.isScrollable = true
        cell?.wraps = false
        delegate = self
        isHidden = true
        setAccessibilityLabel(label)
    }
    required init?(coder: NSCoder) { fatalError() }

    /// Shows the field with the name chosen, in the font the name is drawn in when it changes,
    /// once any menu that started it has closed: the table takes focus back when one does.
    func begin(_ name: String, font: NSFont? = nil) {
        cancelled = false
        if let font { self.font = font }
        stringValue = name
        isHidden = false
        RunLoop.main.perform(inModes: [.default]) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, let window = self.window, !self.isHidden else { return }
                window.makeFirstResponder(self)
                // The window's shared field editor draws its own background, a dark box in the dark
                // appearance, and the system's selection; AppKit sets its background again for each field.
                if let editor = self.currentEditor() as? NSTextView {
                    editor.drawsBackground = false
                    editor.insertionPointColor = Theme.t1
                    editor.selectedTextAttributes = [.backgroundColor: Theme.textSelection, .foregroundColor: Theme.t1]
                }
                self.currentEditor()?.selectAll(nil)
            }
        }
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        guard selector == #selector(NSResponder.cancelOperation(_:)) else { return false }
        cancelled = true
        window?.makeFirstResponder(nil)
        return true
    }

    func controlTextDidEndEditing(_ notification: Notification) {
        guard !isHidden else { return }
        isHidden = true
        onEnd?(cancelled ? nil : stringValue)
    }
}
