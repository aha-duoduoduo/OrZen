import AppKit

/// The conversation's settings at the window's top right, beside the folder and panel buttons:
/// where it runs, and what the agent's extensions show (as Pi's footer does) as an icon. The
/// composer fills them and builds their menus; the top bar places them.
@MainActor
final class ConversationControls: NSView {
    let location = MenuButton()
    let status = MenuButton()

    private static let gap: CGFloat = 2

    override init(frame: NSRect) {
        super.init(frame: frame)
        status.opensMenu = false
        status.icon = "puzzlepiece.extension"
        // Beside the title, which stops growing at 17 (`TopBar.titleFont`): a size under it, as at 100%.
        location.largest = 15.5
        status.largest = 15.5
        for view in [location, status] { addSubview(view) }
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    private var shown: [MenuButton] { [location, status].filter { !$0.isHidden } }

    /// A symbol alone takes the row's box, so symbols stand 30 points apart, as the sidebar's do.
    private func width(of view: MenuButton) -> CGFloat {
        max(Theme.control, view.fittingWidth)
    }

    var fittingWidth: CGFloat {
        let views = shown
        return views.reduce(0) { $0 + width(of: $1) } + CGFloat(max(0, views.count - 1)) * Self.gap
    }

    override func layout() {
        super.layout()
        var x: CGFloat = 0
        for view in shown {
            let width = width(of: view)
            let height = Theme.control
            view.frame = CGRect(x: x, y: round((bounds.height - height) / 2), width: width, height: height)
            x += width + Self.gap
        }
    }

    /// A change of what shows moves the controls, and the title beside them.
    func changed() {
        needsLayout = true
        superview?.needsLayout = true
    }
}
