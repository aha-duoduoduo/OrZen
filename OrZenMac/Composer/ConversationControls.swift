import AppKit

@MainActor
final class ConversationControls: NSView {
    let location = MenuButton()
    let status = MenuButton()
    /// What came lately is awaited: the light over the title goes over the project too.
    var awaiting = false { didSet { if awaiting != oldValue { sweep() } } }

    private static let gap: CGFloat = 2

    override init(frame: NSRect) {
        super.init(frame: frame)
        status.opensMenu = false
        status.icon = "puzzlepiece.extension"
        for view in [location, status] { addSubview(view) }
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    private var shown: [MenuButton] { [location, status].filter { !$0.isHidden } }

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
        sweep()
    }

    private func sweep() {
        if let layer = location.layer { Shimmer.show(awaiting, over: layer) }
    }

    func changed() {
        needsLayout = true
        superview?.needsLayout = true
    }
}
