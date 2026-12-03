import AppKit

/// The text's size for a moment, as ⌘+, ⌘- and ⌘0 or the 显示 menu change it: a glass capsule
/// with a magnifying glass, the percentage and, away from 100%, a button back to it. It stands in
/// the top row over the middle of the conversation's column (`TopBar`), where neither the row's
/// words nor the conversation's are; it stays while the pointer is on it.
@MainActor
final class ZoomHUD: NSView {
    var onReset: (() -> Void)?
    /// It came or went: the title beside it makes room or takes it back.
    var onShown: (() -> Void)?

    static let height: CGFloat = 36
    private static let radius: CGFloat = 14

    private let glass = NSGlassEffectView()
    private let content = FlippedView()
    private let border = PassingView()
    private let icon = SymbolView(symbol: "magnifyingglass", size: 13, color: Theme.t2)
    private let percentLabel = NSTextField(labelWithString: "100%")
    private let resetButton = ZoomResetButton(title: String(localized: "恢复默认"))

    private var showsReset = false
    private var hovering = false
    private var hideTimer: Timer?
    private var showId = 0
    private var pointerArea: NSTrackingArea?

    /// Shown, or on its way out.
    var isShown: Bool { !isHidden }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        isHidden = true
        alphaValue = 0

        glass.cornerRadius = Self.radius
        glass.tintColor = Theme.groundTint
        glass.contentView = content
        addSubview(glass)

        border.wantsLayer = true
        border.layer?.cornerRadius = Self.radius
        border.layer?.cornerCurve = .continuous
        border.layer?.borderWidth = 1
        border.layer?.borderColor = Theme.overlayEdge.cgColor
        addSubview(border)

        percentLabel.font = .monospacedDigitSystemFont(ofSize: 13.5, weight: .medium)
        percentLabel.textColor = Theme.t1
        percentLabel.alignment = .center
        resetButton.onPress = { [weak self] in self?.onReset?() }

        for subview in [icon, percentLabel, resetButton] as [NSView] { content.addSubview(subview) }
    }
    required init?(coder: NSCoder) { fatalError() }

    deinit {
        MainActor.assumeIsolated { hideTimer?.invalidate() }
    }

    override var isFlipped: Bool { true }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        border.layer?.borderColor = Theme.overlayEdge.cgColor
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let pointerArea { removeTrackingArea(pointerArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        addTrackingArea(area)
        pointerArea = area
    }

    override func mouseEntered(with event: NSEvent) {
        hovering = true
        hideTimer?.invalidate()
        hideTimer = nil
    }

    override func mouseExited(with event: NSEvent) {
        hovering = false
        scheduleHide(after: 0.9)
    }

    func show(percent: String, canReset: Bool) {
        showId += 1
        hideTimer?.invalidate()
        hideTimer = nil

        percentLabel.stringValue = percent
        showsReset = canReset
        resetButton.isHidden = !canReset
        setAccessibilityLabel(String(localized: "字号 \(percent)"))

        let wasHidden = isHidden || alphaValue < 0.05
        if isHidden {
            isHidden = false
            onShown?()
        }
        needsLayout = true
        if wasHidden {
            alphaValue = 0
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.14
                context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                animator().alphaValue = 1
            }
        } else {
            alphaValue = 1
        }
        if !hovering { scheduleHide(after: canReset ? 1.8 : 1.1) }
    }

    private func scheduleHide(after delay: TimeInterval) {
        hideTimer?.invalidate()
        let token = showId
        hideTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.showId == token, !self.hovering else { return }
                NSAnimationContext.runAnimationGroup({ context in
                    context.duration = 0.22
                    context.timingFunction = CAMediaTimingFunction(name: .easeIn)
                    self.animator().alphaValue = 0
                }, completionHandler: { [weak self] in
                    MainActor.assumeIsolated {
                        guard let self, self.showId == token else { return }
                        self.isHidden = true
                        self.onShown?()
                    }
                })
            }
        }
    }

    var fittingWidth: CGFloat {
        let base: CGFloat = 12 + 16 + 8 + 44
        return showsReset ? base + 8 + resetButton.fittingWidth + 5 : base + 12
    }

    override func layout() {
        super.layout()
        glass.frame = bounds
        border.frame = bounds
        let h = bounds.height
        icon.frame = CGRect(x: 12, y: floor((h - 16) / 2), width: 16, height: 16)
        let labelHeight = ceil(percentLabel.intrinsicContentSize.height)
        percentLabel.frame = CGRect(x: icon.frame.maxX + 8, y: floor((h - labelHeight) / 2), width: 44, height: labelHeight)
        if showsReset {
            let width = resetButton.fittingWidth
            resetButton.frame = CGRect(x: bounds.width - 5 - width, y: 5, width: width, height: h - 10)
        }
    }
}

/// The capsule's way back to 100%.
@MainActor
private final class ZoomResetButton: PressView {
    var onPress: (() -> Void)?
    private let title: String
    let fittingWidth: CGFloat
    private static let font = NSFont.systemFont(ofSize: 13, weight: .medium)

    init(title: String) {
        self.title = title
        fittingWidth = ceil(LineText.width(LineText.string(title, font: Self.font, color: Theme.t1))) + 20
        super.init(frame: .zero)
        setAccessibilityLabel(title)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        (hovering ? Theme.sel.blended(withFraction: 0.35, of: Theme.t2) ?? Theme.sel : Theme.sel).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 9, yRadius: 9).fill()
        // Drawn now, for the appearance it is drawn in.
        let text = LineText.string(title, font: Self.font, color: Theme.t1)
        let width = LineText.width(text)
        LineText.draw(text, width: width, in: CGRect(x: floor((bounds.width - width) / 2), y: 0, width: width + 2, height: bounds.height))
    }

    override func hoverChanged() { needsDisplay = true }
    override func press() { onPress?() }
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
}

/// The capsule's edge, which lets clicks through to what it rims.
private final class PassingView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}
