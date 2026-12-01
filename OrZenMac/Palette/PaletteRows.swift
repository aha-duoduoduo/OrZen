import AppKit
import OrZenKit

/// A palette row: HStack(spacing: 10) of the title and its place, then the time and the state, as
/// a sidebar row ends, or the shortcut; padded 12, 40 high. The highlighted one has a rounded fill.
final class PaletteRow: PressView {
    var onHover: (() -> Void)?
    var onPress: (() -> Void)?
    /// Where the title starts; the icon, if any, is centered at `iconCenter`.
    var leading: CGFloat = 12
    var iconCenter: CGFloat = 16
    private var icon: NSImage?
    private var logo: LogoMark?
    private let fill = FillView(radius: 10)
    /// A conversation's state.
    private let dot = StateDotView(frame: .zero)
    private var title = NSAttributedString()
    private var detail: NSAttributedString?
    private var time: NSAttributedString?
    private var shortcut: NSAttributedString?
    private var detailSymbol = "folder"
    private var shown: (title: String, detail: String, icon: String?, logo: LogoMark?, time: String?, glyph: Glyph?, shortcut: String?, match: String?, selected: Bool)?

    override init(frame: NSRect) {
        super.init(frame: frame)
        fill.clickThrough = true
        addSubview(fill)
        addSubview(dot)
    }
    required init?(coder: NSCoder) { fatalError() }

    func configure(_ entry: PaletteEntry, selected: Bool) {
        if let shown, shown.title == entry.title, shown.detail == entry.detail, shown.icon == entry.icon, shown.logo == entry.logo, shown.time == entry.time,
           shown.glyph == entry.glyph, shown.shortcut == entry.shortcut, shown.match == entry.match, shown.selected == selected,
           detailSymbol == entry.detailSymbol { return }
        shown = (entry.title, entry.detail, entry.icon, entry.logo, entry.time, entry.glyph, entry.shortcut, entry.match, selected)
        detailSymbol = entry.detailSymbol
        logo = entry.logo
        icon = entry.logo != nil ? nil : entry.icon.flatMap { Symbol.image($0, size: 12, color: Theme.t3) }
        // The fill marks the row; the same weight keeps the text from shifting as it moves. What
        // was searched for is a step heavier where it was found, as Spotlight marks it.
        title = Self.marked(entry.title, entry.match, font: Theme.ui(), color: Theme.t1)
        // On the chosen row's fill the third gray falls under 4.5:1; the second reads.
        let quiet = selected ? Theme.t2 : Theme.t3
        detail = entry.detail.isEmpty ? nil : Self.marked(entry.detail, entry.match, font: Theme.meta(), color: quiet)
        shortcut = entry.shortcut.map { LineText.string($0, font: Theme.meta(), color: quiet) }
        time = entry.time.map { LineText.string($0, font: Theme.meta(), color: quiet) }
        dot.show(entry.glyph)
        dot.isHidden = entry.glyph == nil
        fill.fill = selected ? Theme.sel : .clear
        // Read out in parts, with the language's own pause between them.
        setAccessibilityLabel([entry.title, entry.detail, entry.time ?? ""].filter { !$0.isEmpty }.joined(separator: String(localized: "，")))
        needsLayout = true
        needsDisplay = true
    }

    /// `text` with `match` a step heavier where it is found: in the title, or in the place when
    /// that is what was found.
    private static func marked(_ text: String, _ match: String?, font: NSFont, color: NSColor) -> NSAttributedString {
        let marked = NSMutableAttributedString(attributedString: LineText.string(text, font: font, color: color))
        if let match, !match.isEmpty, let found = text.range(of: match, options: .caseInsensitive) {
            marked.addAttribute(.font, value: NSFont.systemFont(ofSize: font.pointSize, weight: .semibold), range: NSRange(found, in: text))
        }
        return marked
    }

    override func layout() {
        super.layout()
        fill.frame = bounds
        dot.frame = CGRect(x: bounds.maxX - 12 - Theme.iconSize, y: bounds.midY - Theme.iconSize / 2, width: Theme.iconSize, height: Theme.iconSize)
    }

    override func draw(_ dirtyRect: NSRect) {
        // From the end: the shortcut, or the state and the time before it (their right edges in
        // line from row to row), 10, a spacer of at least 8, 10, then the text.
        var end = bounds.maxX - 12
        if let shortcut {
            let width = LineText.width(shortcut)
            LineText.draw(shortcut, width: width, in: CGRect(x: end - width, y: 0, width: width, height: bounds.height))
            end -= width + 10
        } else {
            if !dot.isHidden || time != nil { end = dot.frame.minX - 10 }
            if let time {
                let width = LineText.width(time)
                LineText.draw(time, width: width, in: CGRect(x: end - width, y: 0, width: width, height: bounds.height))
                end -= width + 10
            }
        }
        if let logo {
            logo.draw(centeredIn: CGRect(x: iconCenter - 7, y: 0, width: 14, height: bounds.height), color: Theme.t3)
        } else if let icon {
            icon.draw(in: CGRect(x: iconCenter - icon.size.width / 2, y: (bounds.height - icon.size.height) / 2, width: icon.size.width, height: icon.size.height))
        }
        let available = max(0, end - 8 - 10 - leading)
        // The place keeps its width, up to a third, and ends where the time begins, in line from
        // row to row; the title is cut. Right after each title, places formed a ragged column.
        // A folder's mark before the place keeps it apart from the time after it.
        let mark = detail == nil ? nil : Symbol.image(detailSymbol, size: 10, color: Theme.t3)
        let markWidth = mark.map { ceil($0.size.width) + 5 } ?? 0
        let detailWidth = min(detail.map(LineText.width) ?? 0, available / 3)
        if let detail {
            let placeEnd = end - 6
            LineText.draw(detail, in: CGRect(x: placeEnd - detailWidth, y: 0, width: detailWidth, height: bounds.height))
            if let mark {
                Symbol.draw(mark, centeredIn: CGRect(x: placeEnd - detailWidth - markWidth, y: 0, width: ceil(mark.size.width), height: bounds.height))
            }
        }
        let titleWidth = LineText.width(title)
        let shownTitle = min(titleWidth, max(0, available - (detail == nil ? 0 : 6 + detailWidth + markWidth + 16)))
        LineText.draw(title, width: titleWidth, in: CGRect(x: leading, y: 0, width: shownTitle, height: bounds.height))
    }

    override func hoverChanged() {
        if hovering { onHover?() }
    }

    override func press() { onPress?() }
}

/// “对话” or “操作” over a section: padded 12 and 6 from the top, in a 28 high line.
final class SectionLabel: NSView {
    let text: String
    private let string: NSAttributedString

    init(text: String) {
        self.text = text
        string = LineText.string(text, font: Theme.meta(), color: Theme.t3)
        super.init(frame: .zero)
        setAccessibilityElement(true)
        setAccessibilityRole(.staticText)
        setAccessibilityLabel(text)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        LineText.draw(string, in: CGRect(x: 12, y: 6, width: bounds.width - 24, height: bounds.height - 6))
    }
}

/// A divider one pixel thick: SwiftUI's `Divider().opacity(0.5)`.
final class Hairline: NSView {
    override init(frame: NSRect) {
        super.init(frame: frame)
        alphaValue = 0.5
    }
    required init?(coder: NSCoder) { fatalError() }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.separatorColor.setFill()
        CGRect(x: 0, y: 0, width: bounds.width, height: 1 / (window?.backingScaleFactor ?? 2)).fill(using: .sourceOver)
    }
}

