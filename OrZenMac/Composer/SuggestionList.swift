import AppKit
import OrZenKit

/// What the list above the composer offers: the agent's commands while a message starts with
/// `/`, or the project's files and folders while a word starts with `@`.
enum Suggestion: Equatable {
    case command(AgentCommand)
    case file(ProjectEntry)
}

/// The suggestions above the composer. Up and down move the highlight; the composer takes the
/// highlighted one on Return or Tab.
@MainActor
final class SuggestionListView: NSView {
    var onChoose: ((Suggestion) -> Void)?
    private let glass = NSGlassEffectView()
    private let scroll = NSScrollView()
    private let list = FlippedView()
    private var rows: [PaletteRow] = []
    private(set) var items: [Suggestion] = []
    private var index = 0

    static let rowHeight: CGFloat = 32
    static let maxVisible = 7
    static let padding: CGFloat = 6
    /// The composer's text and add button, from its left edge (`ComposerView`).
    static let textLeft: CGFloat = 42
    static let iconCenter: CGFloat = 22

    var fittingHeight: CGFloat { CGFloat(min(items.count, Self.maxVisible)) * Self.rowHeight + Self.padding * 2 }
    var current: Suggestion? { items.indices.contains(index) ? items[index] : nil }

    override init(frame: NSRect) {
        super.init(frame: frame)
        scroll.documentView = list
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.automaticallyAdjustsContentInsets = false
        // The composer's corners, its rows' concentric inside them.
        glass.cornerRadius = Theme.cardRadius
        // Darker than the composer's glass: it floats over text, which should not read through it.
        glass.tintColor = Theme.groundTint
        glass.contentView = scroll
        addSubview(glass)
        isHidden = true
        wantsLayer = true
        setAccessibilityRole(.list)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    /// The commands matching `query`, the name typed after `/`: those whose name starts with it
    /// first, then those that contain it.
    static func matches(_ commands: [AgentCommand], _ query: String) -> [AgentCommand] {
        let query = query.lowercased()
        guard !query.isEmpty else { return commands }
        let starts = commands.filter { $0.name.lowercased().hasPrefix(query) }
        let contains = commands.filter { !$0.name.lowercased().hasPrefix(query) && $0.name.lowercased().contains(query) }
        return starts + contains
    }

    func show(_ items: [Suggestion]) {
        let keep = current.flatMap { current in items.firstIndex(of: current) }
        self.items = items
        index = keep ?? 0
        if case .file = items.first { setAccessibilityLabel(String(localized: "文件")) } else { setAccessibilityLabel(String(localized: "命令")) }
        while rows.count < items.count {
            let row = PaletteRow(frame: .zero)
            // The words start where the composer's do, under what was typed; a file's symbol
            // over the add button.
            row.leading = Self.textLeft - Self.padding
            row.iconCenter = Self.iconCenter - Self.padding
            row.onHover = { [weak self, weak row] in
                guard let self, let row, let at = self.rows.firstIndex(where: { $0 === row }) else { return }
                self.highlight(at)
            }
            row.onPress = { [weak self, weak row] in
                guard let self, let row, let at = self.rows.firstIndex(where: { $0 === row }), self.items.indices.contains(at) else { return }
                self.onChoose?(self.items[at])
            }
            rows.append(row)
            list.addSubview(row)
        }
        for (position, row) in rows.enumerated() {
            row.isHidden = position >= items.count
            if position < items.count { row.configure(entry(items[position]), selected: position == index) }
        }
        let appearing = isHidden && !items.isEmpty
        isHidden = items.isEmpty
        needsLayout = true
        // A new list starts at its top.
        if keep == nil { list.scroll(.zero) }
        // It comes in softly; it goes at once, as a choice is made. On the layer: the glass in it
        // does not follow the view's alpha.
        if appearing, let layer {
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 0
            fade.toValue = 1
            fade.duration = 0.12
            fade.timingFunction = CAMediaTimingFunction(name: .easeOut)
            layer.add(fade, forKey: "appear")
        }
    }

    func hide() {
        items = []
        isHidden = true
    }

    func move(_ step: Int) { highlight(min(max(0, index + step), items.count - 1)) }

    private func highlight(_ next: Int) {
        guard items.indices.contains(next), next != index else { return }
        if items.indices.contains(index) { rows[index].configure(entry(items[index]), selected: false) }
        index = next
        rows[index].configure(entry(items[index]), selected: true)
        list.scrollToVisible(rows[index].frame.insetBy(dx: 0, dy: -Self.padding))
    }

    /// A command by its name and what it does; a file by its name and the folder it is in, a
    /// folder with “/” after its name.
    private func entry(_ item: Suggestion) -> PaletteEntry {
        switch item {
        case .command(let command):
            return PaletteEntry(title: "/" + command.name, detail: command.description ?? "", glyph: nil, shortcut: nil, target: nil) {}
        case .file(let file):
            let cut = file.path.lastIndex(of: "/")
            let name = cut.map { String(file.path[file.path.index(after: $0)...]) } ?? file.path
            return PaletteEntry(title: name + (file.isFolder ? "/" : ""), detail: cut.map { String(file.path[..<$0]) } ?? "",
                                icon: file.isFolder ? "folder" : "doc", glyph: nil, shortcut: nil, target: nil) {}
        }
    }

    override func layout() {
        super.layout()
        glass.frame = bounds
        scroll.frame = glass.bounds
        let width = bounds.width - Self.padding * 2
        for (position, row) in rows.enumerated() {
            row.frame = CGRect(x: Self.padding, y: Self.padding + CGFloat(position) * Self.rowHeight, width: width, height: Self.rowHeight)
        }
        list.frame = CGRect(x: 0, y: 0, width: bounds.width, height: CGFloat(items.count) * Self.rowHeight + Self.padding * 2)
    }
}
