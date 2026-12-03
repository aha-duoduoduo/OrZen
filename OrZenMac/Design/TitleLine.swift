import AppKit

/// A title on one line, drawn as the sidebar's rows draw theirs (`LineText`): cut short with an
/// ellipsis, the whole of it under the pointer. A title a model wrote comes in as it does in the
/// sidebar (`TitleReveal`): the old one blurs away, then the new one's characters come out of a
/// blur. Its frame reaches `margin` past the words on every side, room for the blur.
final class TitleLine: NSView {
    static let margin: CGFloat = 8
    private(set) var font: NSFont
    let color: NSColor
    /// The height of the words' line, without the margins.
    private(set) var lineHeight: CGFloat
    private var line = NSAttributedString()
    private var reveal: TitleReveal?
    /// The title it replaces, while it goes.
    private var old = NSAttributedString()
    private var link: CADisplayLink?

    init(font: NSFont, color: NSColor) {
        self.font = font
        self.color = color
        lineHeight = ceil(NSLayoutManager().defaultLineHeight(for: font))
        super.init(frame: .zero)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }
    var text: String { line.string }

    func setFont(_ newFont: NSFont) {
        font = newFont
        lineHeight = ceil(NSLayoutManager().defaultLineHeight(for: newFont))
        let current = line.string
        if !current.isEmpty {
            line = LineText.string(current, font: font, color: color)
        }
        updateToolTip()
        needsDisplay = true
    }

    /// `revealing`: a title a model wrote, replacing the one shown in the same place; any other
    /// change shows at once.
    func show(_ text: String, revealing: Bool) {
        guard text != line.string else { return }
        let before = line
        line = LineText.string(text, font: font, color: color)
        if revealing, before.length > 0, window != nil {
            old = before
            reveal = TitleReveal(from: before.string, to: text, at: CACurrentMediaTime())
            if link == nil {
                let link = displayLink(target: self, selector: #selector(step))
                link.add(to: .main, forMode: .common)
                self.link = link
            }
        } else {
            stop()
        }
        updateToolTip()
        setAccessibilityValue(text)
        needsDisplay = true
    }

    private func stop() {
        link?.invalidate()
        link = nil
        reveal = nil
    }

    @objc private func step() {
        if reveal?.isOver(at: CACurrentMediaTime()) ?? true { stop() }
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        let rect = bounds.insetBy(dx: Self.margin, dy: Self.margin)
        guard let reveal else {
            LineText.draw(line, in: rect)
            return
        }
        let now = CACurrentMediaTime()
        if reveal.leaving(at: now) {
            let look = reveal.old(at: now)
            LineText.draw(old, in: rect) { _ in look }
        } else {
            LineText.draw(line, in: rect) { reveal.character($0, at: now) }
        }
    }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        updateToolTip()
    }

    private func updateToolTip() {
        let room = bounds.width - Self.margin * 2
        let full = room > 0 && LineText.width(line) > room ? line.string : nil
        if toolTip != full { toolTip = full }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil { stop() }
    }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .staticText }
}
