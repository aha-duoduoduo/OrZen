import AppKit
import OrZenKit
import SwiftUI

/// A sidebar row's view. Rows sit 8 in from the sidebar's edges and draw their own text; the
/// space a row keeps above itself is at its top.
class SidebarCell: HoverView {
    static let inset: CGFloat = 8

    required override init(frame: NSRect) { super.init(frame: frame) }
    required init?(coder: NSCoder) { fatalError() }

    @MainActor func configure(_ row: SidebarRow, app: AppModel, ui: WindowState, now: Date) {}

    /// The row's own box: inside the side insets, below the space above it.
    var box: CGRect {
        CGRect(x: Self.inset, y: bounds.height - contentHeight, width: max(0, bounds.width - Self.inset * 2), height: contentHeight)
    }
    var contentHeight: CGFloat { bounds.height }

    /// Where a group's name starts, after its mark; a conversation's title starts there too, so
    /// the conversations read as the group's.
    var nameX: CGFloat { box.minX + 8 + Self.markBox + Self.markGap }
    /// A mark's box and the space after it: 14 and 6 at 100%, growing with the text.
    static var markBox: CGFloat { Theme.scaled(14) }
    static var markGap: CGFloat { Theme.scaled(6) }
    /// By time, where a conversation's project mark's box starts: every mark centred in it, so marks
    /// of any width line up down the list (the user, 2026-12-06; until then each ended on the line
    /// its day's name starts on, 2026-11-17). The widest, the folder and the bubble, still end on
    /// that line: they draw a point in from their box's edge (measured, 2026-11-17).
    var markedX: CGFloat { nameX - Self.markBox + Theme.scaled(1) }
    /// Where a title starts under its group, by project: where a row's mark starts by time, so the
    /// rows start at one line in either order (the user, 2026-11-25); the marks draw about 12.5 wide.
    var childTitleX: CGFloat { nameX - Theme.scaled(12.5) }
    /// By time, where every conversation's title starts: as far after the line its mark ends on as a
    /// group's name is after what the group's mark draws (about 1.5 in from its box, measured).
    var markedTitleX: CGFloat { nameX + Self.markGap + Theme.scaled(1.5) }

    /// Where a row's state sits, 8 in from its end: every row keeps it, so times, counts and
    /// chevrons line up down the list.
    var slot: CGRect {
        CGRect(x: box.maxX - 8 - Theme.iconSize, y: box.midY - Theme.iconSize / 2, width: Theme.iconSize, height: Theme.iconSize)
    }
}

final class EmptyCell: SidebarCell {
    private var text = NSAttributedString()
    private var shown: SidebarRow?
    private var shownScale: CGFloat = 0

    override func configure(_ row: SidebarRow, app: AppModel, ui: WindowState, now: Date) {
        guard (row != shown || shownScale != Theme.fontScale), case .empty(let value) = row else { return }
        shown = row
        shownScale = Theme.fontScale
        text = LineText.string(value, font: Theme.meta(), color: Theme.t3)
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        LineText.draw(text, in: box.insetBy(dx: 8, dy: 0))
    }
}

/// Past a folded group's tenth conversation: the next one's title, its lower half fading away,
/// over a chevron that shows the rest; after an unfolded group's last, the chevron alone, up, that
/// folds it again. A click anywhere on the row does it; under the pointer the chevron brightens.
final class FoldCell: SidebarCell {
    var onPress: (() -> Void)?
    private var title: NSAttributedString?
    /// By time the titles follow their projects' marks, and the next one's lines up with them.
    private var marked = false
    /// How far the chevron under a half-shown title is lowered from its line's middle.
    private static let drop: CGFloat = 4.5

    override func configure(_ row: SidebarRow, app: AppModel, ui: WindowState, now: Date) {
        switch row {
        case .more(_, let host, let id, let dimmed):
            let text = app.host(host)?.conversations[id].map { $0.title.isEmpty ? String(localized: "新对话") : $0.title } ?? ""
            title = LineText.string(text, font: Theme.ui(), color: Theme.rowTitle)
            marked = app.listOrder == .time
            alphaValue = dimmed ? Theme.dimmed : 1
            setAccessibilityLabel(String(localized: "显示全部对话"))
        case .less:
            title = nil
            alphaValue = 1
            setAccessibilityLabel(String(localized: "只显示前 \(SidebarRow.folded) 个对话"))
        default:
            return
        }
        needsDisplay = true
    }

    override func draw(_ dirtyRect: NSRect) {
        if let title, let context = NSGraphicsContext.current?.cgContext {
            // Where a conversation's row would be, its text cut to nothing before its row's end.
            let row = CGRect(x: box.minX, y: 0, width: box.width, height: Theme.row)
            context.beginTransparencyLayer(in: row, auxiliaryInfo: nil)
            let start = marked ? markedTitleX : childTitleX
            LineText.draw(title, in: CGRect(x: start, y: 0, width: max(0, slot.minX - 6 - start), height: Theme.row))
            context.setBlendMode(.destinationIn)
            NSGradient(colors: [.black.withAlphaComponent(0.6), .clear], atLocations: [0, 0.8], colorSpace: .sRGB)?.draw(in: row, angle: 90)
            context.endTransparencyLayer()
        }
        // Under a half-shown title, as far under its visible end as over the next group's name
        // (measured: centred on its line it was 6.5 under the one and 27.5 over the other).
        let drop = title == nil ? 0 : Self.drop
        let line = CGRect(x: box.minX, y: bounds.height - Theme.fold + 2 * drop, width: box.width, height: Theme.fold - 2 * drop)
        if let chevron = Symbol.image(title == nil ? "chevron.up" : "chevron.down", size: 10, weight: .semibold, color: hovering ? Theme.t1 : Theme.t3) {
            Symbol.draw(chevron, centeredIn: line)
        }
    }

    override func mouseDown(with event: NSEvent) { onPress?() }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityPerformPress() -> Bool {
        onPress?()
        return true
    }
}
