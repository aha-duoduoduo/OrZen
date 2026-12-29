import AppKit

final class TitleLine: NSView {
    static let margin: CGFloat = 8
    private(set) var font: NSFont
    let color: NSColor
    private(set) var lineHeight: CGFloat
    private var line = NSAttributedString()
    private var reveal: TitleReveal?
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
    var wordsWidth: CGFloat { min(max(LineText.width(line), reveal == nil ? 0 : LineText.width(old)), max(0, bounds.width - Self.margin * 2)) }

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
