import AppKit
import OrZenKit
import SwiftUI

/// A conversation: title and state, by time with its project's mark before the title. Selected
/// rows are raised; it opens on mouse down, as list selections in the system do.
final class ConversationCell: SidebarCell {
    /// A click, with the keys held: ⌘ and ⇧ pick, as in a Finder list.
    var onPress: ((NSEvent.ModifierFlags) -> Void)?
    /// The pointer rested on the row: a click is likely.
    var onRest: (() -> Void)?
    /// The right-click menu.
    var onMenu: (() -> NSMenu?)?
    /// The title as typed when renaming ends, `nil` when it was cancelled.
    var onRename: ((String?) -> Void)?
    private var rest: Timer?
    private let field = RenameField(font: Theme.ui(), label: String(localized: "对话标题"))
    private let dot = StateDotView(frame: .zero)
    private var title = NSAttributedString()
    /// The full title as last shown, and its font and color.
    private var shownTitle: String?
    private var titleFont = Theme.ui()
    private var titleColor = Theme.t1
    /// A title a model wrote coming in, and the old one it replaces as it was drawn.
    private var reveal: TitleReveal?
    private var oldTitle = NSAttributedString()
    private var revealTimer: Timer?
    private var selected = false
    private var picked = false
    private var shown: Shown?
    /// While ⌘ is held: the number that opens this conversation, before its state.
    var jump: Int? {
        didSet {
            guard jump != oldValue else { return }
            hint = jump.map { LineText.string("⌘\($0)", font: .monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .medium), color: Theme.t2) }
            // The number fades in and out, and the title's end with it.
            wantsLayer = true
            let fade = CATransition()
            fade.type = .fade
            fade.duration = 0.15
            layer?.add(fade, forKey: "jump")
            needsDisplay = true
        }
    }
    private var hint: NSAttributedString?
    /// The coordinator of its project's team is marked before its state; a role is its name.
    private var coordinatorMark: NSImage?
    /// Where the title, the number under ⌘ and a pin may end: before the state's dot.
    private var contentEnd: CGFloat { slot.minX - 6 }

    private var mark: LogoMark?
    private var markIcon: NSImage?

    private struct Shown: Equatable {
        var conversation: Conversation
        var selected: Bool
        var picked: Bool
        var dimmed: Bool
        var renaming: Bool
        /// What is before the title, when anything is: a symbol, or the project's own mark.
        var symbol: String?
        var mark: ObjectIdentifier?
        /// A pin before its state, pinned; by time the pinned are under 置顶, which says it.
        var pin: Bool
        var coordinator: Bool
        var fontScale: CGFloat
    }

    required init(frame: NSRect) {
        super.init(frame: frame)
        addSubview(dot)
        field.onEnd = { [weak self] title in
            self?.needsDisplay = true
            self?.onRename?(title)
        }
        addSubview(field)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func configure(_ row: SidebarRow, app: AppModel, ui: WindowState, now: Date) {
        guard case .conversation(let host, let id, let dimmed, let marked) = row, let model = app.host(host), let conversation = model.conversations[id] else { return }
        let project = marked && conversation.isProject ? conversation.projectPath : nil
        mark = project.flatMap { ProjectIcons.shared.mark(host: model, cwd: $0) }
        let open = app.selection == .conversation(host: host, id: id)
        let picked = !open && ui.picked.contains(.conversation(host: host, id: id))
        let selected = open || picked
        let renaming = ui.renaming == .conversation(host: host, id: id)
        let next = Shown(conversation: conversation, selected: selected, picked: picked, dimmed: dimmed, renaming: renaming,
                         symbol: marked ? (project == nil ? "bubble.left" : "folder") : nil, mark: mark.map { ObjectIdentifier($0.mask) },
                         pin: !marked && conversation.pinnedAt != nil,
                         coordinator: conversation.isCoordinator && (!marked || conversation.archivedAt != nil),
                         fontScale: Theme.fontScale)
        guard next != shown else { return }
        let startsRenaming = renaming && shown?.renaming != true
        let changing = shown?.conversation.id == conversation.id
        shown = next
        let state = SidebarModel.glyph(conversation, now: now)
        // Not seen yet, finished or failed: the filled mark and the heavier title go together.
        // Selection floats the row, as the user's reference has it; the words keep their weight
        // and width, so the title does not cut differently once chosen.
        let weight: NSFont.Weight = state == .unread || state == .failedUnread ? .semibold : .regular
        let text = conversation.title.isEmpty ? String(localized: "新对话") : conversation.title
        // Only one a while quiet steps back, as the reference's inactive row does, an old seen
        // failure too, its mark kept; a finished one reads as plainly as the rest.
        // Archived, it is put away: as quiet as an inactive one.
        let quiet = state == .inactive || conversation.archivedAt != nil || (state == .failed && SidebarModel.isQuiet(conversation, now: now))
        titleFont = Theme.ui(weight)
        // Three steps: what asks for a look as bright as text that is read (the open one, one
        // running or going on, waiting, not seen yet); the rest a step under it; the quiet ones
        // under that. Until 2026-11-11 every title but the quiet ones was as bright as the text
        // beside the list.
        let live = selected || [.running, .awaiting, .needs, .unread, .failedUnread].contains(state)
        titleColor = live ? Theme.t1 : quiet ? Theme.t2 : Theme.rowTitle
        // Renamed in the title's own font: the words do not move as the field takes their place.
        if startsRenaming { field.begin(conversation.title, font: titleFont) } else if !renaming { field.isHidden = true }
        // A title a model wrote comes in out of a blur; any other change shows at once.
        if changing, let before = shownTitle, before != text, conversation.titleSource == "generated", !renaming, window != nil {
            oldTitle = title
            startReveal(from: before, to: text)
        } else if !changing || reveal?.target != text {
            stopReveal()
        }
        shownTitle = text
        title = LineText.string(text, font: titleFont, color: titleColor)
        coordinatorMark = next.coordinator ? Self.coordinatorImage : nil
        // Every row ends in its dot, done and quiet ones too, so the ends line up down the list.
        dot.show(state, changing: changing)
        self.selected = selected
        self.picked = picked
        markIcon = next.symbol.flatMap { Symbol.image($0, size: Theme.symbolBeside, color: Theme.t3) }
        alphaValue = dimmed ? Theme.dimmed : 1
        // The mark says where it is to the eye; VoiceOver says it in words.
        let named = next.coordinator ? String(localized: "\(text)，协调") : text
        setAccessibilityLabel(marked ? named + String(localized: "，") + model.placeName(project) : named)
        updateToolTip()
        needsDisplay = true
    }

    /// By time, its project's mark ends where its day's name starts, and its title follows it as a
    /// group's name follows the group's mark (2026-11-17, the user chose this over the mark in the
    /// groups' column, then asked for these lines, `markedX`).
    private var markRect: CGRect { CGRect(x: markedX + inkInset, y: box.minY, width: Self.markWidth, height: box.height) }
    private static var markWidth: CGFloat { Theme.markBox }
    /// Between a mark and its title, as between a group's mark and its name.
    static let markGap: CGFloat = 6
    /// A symbol's drawing in from its box's right edge: the folder and the bubble end a point in
    /// (measured, 2026-11-17).
    static let symbolInset: CGFloat = 1
    /// How far in from its box's right edge what the mark draws ends: a project's own is drawn its
    /// width, 11 to 13.5 points, centered.
    private var inkInset: CGFloat {
        guard let mark else { return Self.symbolInset }
        return max(0, (Self.markWidth - mark.size.width) / 2)
    }
    /// Where its title starts: after its mark when it has one, all in one column.
    private var titleX: CGFloat { shown?.symbol == nil ? childTitleX : markedTitleX }

    private func startReveal(from old: String, to new: String) {
        reveal = TitleReveal(from: old, to: new, at: CACurrentMediaTime())
        revealTimer?.invalidate()
        let timer = Timer(timeInterval: 1.0 / 60, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.revealStep() }
        }
        RunLoop.main.add(timer, forMode: .common)
        revealTimer = timer
    }

    private func revealStep() {
        if reveal?.isOver(at: CACurrentMediaTime()) ?? true { stopReveal() }
        needsDisplay = true
    }

    private func stopReveal() {
        revealTimer?.invalidate()
        revealTimer = nil
        reveal = nil
    }

    /// The title, or while one comes in, the old one going or the new one's characters arriving.
    private func drawTitle(in rect: CGRect) {
        guard let reveal else {
            LineText.draw(title, in: rect)
            return
        }
        let now = CACurrentMediaTime()
        if reveal.leaving(at: now) {
            let look = reveal.old(at: now)
            LineText.draw(oldTitle, in: rect) { _ in look }
        } else {
            LineText.draw(title, in: rect) { reveal.character($0, at: now) }
        }
    }

    override func layout() {
        super.layout()
        updateToolTip()
        dot.frame = slot
        // The field's text starts 2 in from its edge, where the drawn title starts.
        let height = field.intrinsicContentSize.height
        field.frame = CGRect(x: titleX - 2, y: box.midY - height / 2, width: dot.frame.minX - 8 - (titleX - 2), height: height)
    }

    override func menu(for event: NSEvent) -> NSMenu? { onMenu?() }

    /// The open conversation floats; others picked with it lie flat, so the open one stays told
    /// apart among them.
    private var rowState: RowBackground.State { picked ? .picked : selected ? .selected : hovering ? .hover : .none }

    override func hoverChanged() {
        needsDisplay = true
        rest?.invalidate()
        rest = hovering ? Timer.scheduledTimer(withTimeInterval: 0.08, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.onRest?() }
        } : nil
    }

    override func draw(_ dirtyRect: NSRect) {
        // Under the text, a point short of the row at top and bottom: a highlight next to another
        // stays apart. Drawn here, not by a view over the row: the light appearance's open row is
        // opaque and covered its title.
        RowBackground.draw(rowState, in: box.insetBy(dx: 0, dy: 1))
        if let mark {
            mark.draw(centeredIn: markRect, color: Theme.t3)
        } else if let markIcon {
            Symbol.draw(markIcon, centeredIn: markRect)
        }
        // HStack(spacing: 8): title, dot; padded 8. The field takes their place while renaming.
        guard field.isHidden else { return }
        // Before the state: the number held under ⌘, and a pin, which says why it sits on top.
        var end = contentEnd
        if let hint {
            let width = LineText.width(hint)
            LineText.draw(hint, width: width, in: CGRect(x: end - width, y: box.minY, width: width, height: box.height))
            end -= width + 4
        }
        if shown?.pin == true, let pin = Self.pin {
            let width = ceil(pin.size.width)
            Symbol.draw(pin, centeredIn: CGRect(x: end - width, y: box.minY, width: width, height: box.height))
            end -= width + 4
        }
        if let coordinatorMark {
            let width = ceil(coordinatorMark.size.width)
            Symbol.draw(coordinatorMark, centeredIn: CGRect(x: end - width, y: box.minY, width: width, height: box.height))
        }
        drawTitle(in: CGRect(x: titleX, y: box.minY, width: titleRoom, height: box.height))
    }

    private static var pin: NSImage? { Symbol.image("pin.fill", size: 9, color: Theme.t3) }
    /// The coordinator's mark, which the user chose from eight (2026-11-17).
    private static var coordinatorImage: NSImage? { Symbol.image("point.3.connected.trianglepath.dotted", size: 9, color: Theme.t3) }

    /// What the state, and the number under ⌘, a pin or the coordinator's mark, leave the title.
    private var titleRoom: CGFloat {
        var end = contentEnd
        if let hint { end -= LineText.width(hint) + 4 }
        if shown?.pin == true, let pin = Self.pin { end -= ceil(pin.size.width) + 4 }
        if let coordinatorMark { end -= ceil(coordinatorMark.size.width) + 4 }
        return max(0, end - 2 - titleX)
    }

    /// A title cut short shows in full under the pointer, as Finder's and Mail's lists do.
    private func updateToolTip() {
        let full = bounds.width > 0 && LineText.width(title) > titleRoom ? title.string : nil
        if toolTip != full { toolTip = full }
    }

    override func mouseDown(with event: NSEvent) { onPress?(event.modifierFlags) }
    /// A click on a row of a window in the back opens it at once, as Mail's and Finder's lists do.
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityPerformPress() -> Bool {
        onPress?([])
        return true
    }
}
