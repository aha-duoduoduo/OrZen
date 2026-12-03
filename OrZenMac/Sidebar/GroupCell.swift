import AppKit
import OrZenKit
import SwiftUI

/// A project (or the chats, the archive, a day of the list by time): its own mark when one is found (else a folder), a quiet label, its
/// conversations as dots at the end and how many wait for you before them; on hover the dots give way to a chevron that says whether it is open
/// and, left of it, a button to start a conversation in it. Clicking opens or closes it; a project
/// is renamed in place from its menu.
final class GroupCell: SidebarCell {
    /// Asks for the group to open (`true`) or close, from the state it shows now.
    var onToggle: ((Bool) -> Void)?
    var onNew: (() -> Void)? { didSet { plus.action = onNew; needsLayout = true } }
    /// The right-click menu: a project's; the chats and the archive have none.
    var onMenu: (() -> NSMenu?)?
    /// The name as typed when renaming ends, `nil` when it was given up.
    var onRename: ((String?) -> Void)?
    private let plus = IconButton(symbol: StepSymbols.newConversation, size: Theme.symbolBeside, weight: .medium, color: Theme.t2)
    private let chevron = ChevronView()
    private let dots = CountDots()
    private let field = RenameField(font: Theme.ui(.semibold), label: String(localized: "项目名称"))
    private var name = NSAttributedString()
    private var nameWidth: CGFloat = 0
    private var waiting: NSAttributedString?
    private var waitingWidth: CGFloat = 0
    /// A folder for a project, bubbles for the chats, a box for the archive: what sets the group
    /// apart from the conversations under it, as the machine's own mark does for the machine.
    private var icon: NSImage?
    /// The project's own mark, drawn in place of the folder.
    private var logo: LogoMark?
    private var open = true
    private var shown: Shown?

    private struct Shown: Equatable {
        var key: String
        var symbol: String
        var logo: ObjectIdentifier?
        var name: String
        var tally: DotTally
        var open: Bool
        var dimmed: Bool
        var renaming: Bool
        var fontScale: CGFloat
    }

    override var contentHeight: CGFloat { Theme.label }

    required init(frame: NSRect) {
        super.init(frame: frame)
        plus.toolTip = String(localized: "在这个项目里新建对话")
        plus.setAccessibilityLabel(String(localized: "在这个项目里新建对话"))
        plus.takesFirstClick = true
        Pop.hide(plus, animated: false)
        Pop.hide(chevron, animated: false)
        field.onEnd = { [weak self] name in
            self?.needsDisplay = true
            self?.onRename?(name)
        }
        addSubview(dots)
        addSubview(chevron)
        addSubview(plus)
        addSubview(field)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func configure(_ row: SidebarRow, app: AppModel, ui: WindowState, now: Date) {
        let next: Shown
        switch row {
        case .group(let host, let key, let open, let dimmed, _):
            guard let model = app.host(host), let group = model.sidebar.groups[key] else { return }
            logo = ProjectIcons.shared.mark(host: model, cwd: key)
            next = Shown(key: host + "|" + key, symbol: "folder", logo: logo.map { ObjectIdentifier($0.mask) }, name: model.placeName(key),
                         tally: group.tally, open: open, dimmed: dimmed,
                         renaming: ui.renamingProject == ProjectRef(host: host, cwd: key), fontScale: Theme.fontScale)
        case .chats(let open, let dimmed):
            logo = nil
            let tally = app.listedHosts.compactMap { $0.sidebar.groups[""]?.tally }.reduce(DotTally(), +)
            next = Shown(key: "chats", symbol: "bubble.left", logo: nil, name: HostModel.placeName(nil), tally: tally,
                         open: open, dimmed: dimmed, renaming: false, fontScale: Theme.fontScale)
        case .archive(let count, let open, _):
            logo = nil
            next = Shown(key: "archive", symbol: "archivebox", logo: nil, name: String(localized: "group.archive", defaultValue: "归档"), tally: DotTally(count: count),
                         open: open, dimmed: false, renaming: false, fontScale: Theme.fontScale)
        case .day(let day, let open, _, let tally):
            logo = nil
            next = Shown(key: "day." + day.rawValue, symbol: day.symbol, logo: nil, name: day.name, tally: tally,
                         open: open, dimmed: false, renaming: false, fontScale: Theme.fontScale)
        default:
            return
        }
        guard next != shown else { return }
        chevron.setOpen(next.open, animated: shown?.key == next.key)
        let startsRenaming = next.renaming && shown?.renaming != true
        shown = next
        open = next.open
        if startsRenaming { field.begin(next.name) } else if !next.renaming { field.isHidden = true }
        icon = Symbol.image(next.symbol, size: Theme.symbolBeside, color: Theme.t3)
        // A heading over its conversations: their size, heavier, as bright as a plain one of them.
        // (At 12 points and the quiet gray it was the weakest text of the list by project.)
        name = LineText.string(next.name, font: Theme.ui(.semibold), color: Theme.rowTitle)
        nameWidth = LineText.width(name)
        dots.show(next.tally)
        // How many wait for you, open or folded, as the user's reference has it: the one thing
        // in the list to find first.
        let needs = next.tally.needs
        waiting = needs > 0 ? LineText.string(String(localized: "\(needs) 个待处理"), font: Theme.meta(), color: Theme.warm) : nil
        waitingWidth = waiting.map(LineText.width) ?? 0
        alphaValue = next.dimmed ? Theme.dimmed : 1
        let label = String(localized: "\(next.name)，\(next.tally.count) 个对话")
        setAccessibilityLabel(needs > 0 ? label + String(localized: "，\(needs) 个待处理") : label)
        showControls(animated: false)
        needsDisplay = true
        needsLayout = true
    }

    override func layout() {
        super.layout()
        chevron.frame = CGRect(x: slot.midX - ChevronView.size / 2, y: box.midY - ChevronView.size / 2, width: ChevronView.size, height: ChevronView.size)
        // Just left of the chevron.
        plus.frame = CGRect(x: slot.midX - 15 - 12, y: box.midY - 12, width: 24, height: 24)
        // The first dot sits where the conversations' states and the chevron do.
        dots.frame = CGRect(x: slot.midX + CountDots.diameter / 2 - dots.width, y: box.minY, width: dots.width, height: box.height)
        // The field's text starts 2 in from its edge, where the drawn name starts.
        let height = field.intrinsicContentSize.height
        field.frame = CGRect(x: nameX - 2, y: box.midY - height / 2, width: max(0, box.maxX - 8 - (nameX - 2)), height: height)
    }

    override func hoverChanged() {
        showControls(animated: true)
        needsDisplay = true
    }

    /// At rest the dots; under the pointer the chevron and the plus grow out of the dots where
    /// they sit (the chevron out of the last one) as the dots fade; while the name is edited,
    /// neither.
    private func showControls(animated: Bool) {
        let renaming = shown?.renaming == true
        let over = hovering && !renaming
        let dotsAlpha: CGFloat = over || renaming ? 0 : 1
        if dots.alphaValue != dotsAlpha {
            // Back once the controls have mostly gone, so the two do not lie over each other.
            let back = { [weak self] in
                guard let self, self.dots.alphaValue != dotsAlpha, (self.hovering && self.shown?.renaming != true) == over else { return }
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.18
                    self.dots.animator().alphaValue = dotsAlpha
                }
            }
            if !animated {
                dots.alphaValue = dotsAlpha
            } else if over {
                NSAnimationContext.runAnimationGroup { context in
                    context.duration = 0.16
                    context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                    dots.animator().alphaValue = dotsAlpha
                }
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { MainActor.assumeIsolated { back() } }
            }
        }
        for (control, shows, delay) in [(chevron as NSView, over, 0.0), (plus, over && onNew != nil, 0.03)] where (control.alphaValue > 0.5) != shows {
            if shows && animated {
                Pop.show(control, delay: delay)
            } else if shows {
                Pop.show(control)
                control.layer?.removeAllAnimations()
            } else {
                Pop.hide(control, animated: animated)
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        if let logo { logo.draw(centeredIn: markRect, color: Theme.t3) } else if let icon { Symbol.draw(icon, centeredIn: markRect) }
        guard field.isHidden else { return }
        if let waiting, !hovering {
            LineText.draw(waiting, width: waitingWidth, in: CGRect(x: nameEnd - waitingWidth, y: box.minY, width: waitingWidth, height: box.height))
        }
        LineText.draw(name, width: nameWidth, in: nameRect)
    }

    private var markRect: CGRect { CGRect(x: box.minX + 8, y: box.minY, width: Self.markBox, height: box.height) }

    /// Where the name ends: before what the row's end shows, the dots and how many wait for you,
    /// or under the pointer the plus and the chevron.
    private var nameEnd: CGFloat {
        hovering ? (onNew != nil ? plus.frame.midX - 6 : chevron.frame.minX) - 6 : dots.frame.minX - 8
    }

    private var nameRect: CGRect {
        let right = nameEnd - (waiting != nil && !hovering ? waitingWidth + 8 : 0)
        return CGRect(x: nameX, y: box.minY, width: min(nameWidth, max(0, right - nameX)), height: box.height)
    }

    override func menu(for event: NSEvent) -> NSMenu? { onMenu?() }

    override func mouseDown(with event: NSEvent) {}
    override func mouseUp(with event: NSEvent) {
        guard field.isHidden, box.contains(convert(event.locationInWindow, from: nil)) else { return }
        onToggle?(!open)
    }
    /// The first click into a window that is not the key one opens or closes the group too, as it
    /// opens a conversation (the user found it did nothing: coming from another app, only a second
    /// click, on the chevron, did).
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .button }
    override func accessibilityValue() -> Any? { open ? String(localized: "已展开") : String(localized: "已收起") }
    override func accessibilityPerformPress() -> Bool {
        onToggle?(!open)
        return true
    }
    /// The plus shows only under the pointer; VoiceOver finds it among the row's actions.
    override func accessibilityCustomActions() -> [NSAccessibilityCustomAction]? {
        guard onNew != nil else { return nil }
        return [NSAccessibilityCustomAction(name: String(localized: "在这个项目里新建对话")) { [weak self] in
            self?.onNew?()
            return true
        }]
    }
}
