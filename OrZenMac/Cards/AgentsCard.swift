import AppKit
import OrZenKit

/// The open conversation's subagents, on a card every deck has, in the order they started: each
/// with its face and the title its agent gave it, the harness, model and effort it runs with, since
/// when, its state, and what it last said. Each has a card of its own in the deck, which a click
/// here turns to the front; its menu stops it, merges its branch or removes its worktree. Running
/// ones can all be stopped at once. The deck follows the list (`SubagentList`) and hands it here.
@MainActor
final class AgentsController: NSViewController, CardContent {
    var onCardChange: (() -> Void)?
    /// A subagent picked: its card comes to the front.
    var onOpen: ((AgentEntry) -> Void)?
    private var count = 0
    var cardSymbol: String { "person.2" }
    var cardTitle: String { String(localized: "子代理") }
    var cardDetail: String { count > 0 ? "\(count)" : "" }
    /// The list is of the open conversation, already followed.
    func cardCameForward() {}
    private let app: AppModel
    private let list = FlippedView()
    private let scroll = NSScrollView()
    private let footer = PanelFooter()
    private let empty = NSTextField(labelWithString: String(localized: "没有子代理"))
    private var rows: [AgentRow] = []
    private var entries: [AgentEntry] = []
    /// The open conversation's, which the stop, merge and cleanup go to.
    private weak var subagents: SubagentList?

    init(app: AppModel) {
        self.app = app
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func loadView() {
        let root = PanelRootView()
        scroll.documentView = list
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.automaticallyAdjustsContentInsets = false
        empty.font = Theme.meta()
        empty.textColor = Theme.t3
        empty.alignment = .center
        footer.onStopAll = { [weak self] in self?.subagents?.stopAll() }
        for view in [scroll, empty, footer] as [NSView] { root.addSubview(view) }
        root.onLayout = { [weak self] in self?.place() }
        view = root
    }

    // MARK: Showing the list

    /// The open conversation's subagents, as the deck follows them; none without one open.
    func show(_ subagents: SubagentList?) {
        self.subagents = subagents
        let next = subagents?.entries ?? []
        if next.count != count {
            count = next.count
            onCardChange?()
        }
        _ = view
        let running = subagents?.running ?? 0
        footer.running = running
        footer.isHidden = running == 0
        empty.isHidden = !next.isEmpty
        guard next != entries else { return view.needsLayout = true }
        entries = next
        while rows.count < next.count {
            let row = AgentRow()
            row.onPress = { [weak self, weak row] in
                guard let self, let row, let at = self.rows.firstIndex(where: { $0 === row }), self.entries.indices.contains(at) else { return }
                self.onOpen?(self.entries[at])
            }
            row.onMenu = { [weak self, weak row] in
                guard let self, let row, let at = self.rows.firstIndex(where: { $0 === row }), self.entries.indices.contains(at) else { return nil }
                return self.menu(for: self.entries[at])
            }
            rows.append(row)
            list.addSubview(row)
        }
        for (index, row) in rows.enumerated() {
            row.isHidden = index >= next.count
            if index < next.count { row.show(next[index]) }
        }
        view.needsLayout = true
    }

    // MARK: Actions

    /// A subagent's menu: stopping it, and for one on a branch of its own, merging or removing it.
    func menu(for entry: AgentEntry) -> NSMenu? {
        guard case .conversation(let id) = entry.source, let subagents else { return nil }
        let host = subagents.host
        let menu = NSMenu()
        menu.autoenablesItems = false
        let stop = ActionItem(String(localized: "停止")) { host.interrupt(id) }
        stop.isEnabled = entry.isActive
        menu.addItem(stop)
        if let branch = entry.branch {
            menu.addItem(.separator())
            menu.addItem(ActionItem(String(localized: "合并 \(branch)")) { [weak self] in self?.merge(id) })
            menu.addItem(ActionItem(String(localized: "删除工作树")) { [weak self] in
                Task { do { try await host.cleanUpSubagent(id) } catch { self?.app.lastError = error.localizedDescription } }
            })
        }
        return menu
    }

    private func merge(_ id: String) {
        guard let subagents else { return }
        Task { [weak self] in
            do {
                let conflicts = try await subagents.merge(id)
                if !conflicts.isEmpty { self?.app.lastError = String(localized: "有冲突，没有合并：\n\(conflicts.joined(separator: "\n"))") }
            } catch {
                self?.app.lastError = error.localizedDescription
            }
        }
    }

    // MARK: Layout

    private func place() {
        // The card puts this under its title, in the room the list has.
        let bounds = view.bounds
        let footerHeight = footer.isHidden ? 0 : PanelFooter.height
        footer.frame = CGRect(x: 0, y: bounds.height - footerHeight, width: bounds.width, height: footerHeight)
        scroll.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(0, footer.frame.minY))
        // Nothing to list: said once, in the middle of the room the list would have.
        empty.frame = CGRect(x: 16, y: scroll.frame.midY - 9, width: max(0, bounds.width - 32), height: 18)
        var y: CGFloat = 0
        let width = bounds.width - 16
        for row in rows where !row.isHidden {
            let height = row.height(width: width)
            row.frame = CGRect(x: 8, y: y, width: width, height: height)
            y += height + 2
        }
        list.frame = CGRect(x: 0, y: 0, width: bounds.width, height: max(y, scroll.bounds.height))
    }

}

private final class PanelRootView: NSView {
    var onLayout: (() -> Void)?
    override var isFlipped: Bool { true }
    override func layout() {
        super.layout()
        onLayout?()
    }
}

/// How many are running, and stopping them all.
private final class PanelFooter: NSView {
    static let height: CGFloat = 40
    var running = 0 { didSet { if running != oldValue { needsDisplay = true } } }
    var onStopAll: (() -> Void)?
    private let stop = NSButton()

    override init(frame: NSRect) {
        super.init(frame: frame)
        stop.isBordered = false
        stop.attributedTitle = LineText.string(String(localized: "全部停止"), font: Theme.meta(.medium), color: Theme.t2)
        stop.target = self
        stop.action = #selector(stopAll)
        addSubview(stop)
    }
    required init?(coder: NSCoder) { fatalError() }

    override var isFlipped: Bool { true }

    override func layout() {
        super.layout()
        stop.frame = CGRect(x: bounds.width - 16 - 64, y: 0, width: 64, height: bounds.height)
        stop.alignment = .right
    }

    override func draw(_ dirtyRect: NSRect) {
        LineText.draw(LineText.string(String(localized: "\(running) 个在运行"), font: Theme.meta(), color: Theme.t3), in: CGRect(x: 16, y: 0, width: bounds.width - 96, height: bounds.height))
    }

    @objc private func stopAll() { onStopAll?() }
}

/// A subagent: its face and title, its state at the end of that line; under the title the
/// harness's mark, the model, the effort and the time; then what it last said, two lines at most.
/// Raised under the pointer.
private final class AgentRow: PressView {
    var onPress: (() -> Void)?
    var onMenu: (() -> NSMenu?)?
    private let fill = FillView(radius: 10)
    private let dot = StateDotView(frame: .zero)
    private let face = PixelFaceView()
    private var entry: AgentEntry?
    private var said = NSAttributedString()

    private static let padding: CGFloat = 10
    private static let avatar: CGFloat = 28
    private static let avatarLeft: CGFloat = 6
    private static let textLeft: CGFloat = avatarLeft + avatar + 10
    private static let mark: CGFloat = 12
    /// The title's line and the one under it, the face beside the two.
    private static let head: CGFloat = 18 + 16
    private static let line: CGFloat = 17

    override init(frame: NSRect) {
        super.init(frame: frame)
        fill.clickThrough = true
        addSubview(fill)
        addSubview(face)
        addSubview(dot)
    }
    required init?(coder: NSCoder) { fatalError() }

    func show(_ entry: AgentEntry) {
        self.entry = entry
        dot.show(entry.glyph)
        face.show(entry.face, mood: entry.mood, seed: entry.seed)
        let now = entry.branch.map { "\($0) · " + entry.now } ?? entry.now
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byWordWrapping
        paragraph.minimumLineHeight = Self.line
        paragraph.maximumLineHeight = Self.line
        said = NSAttributedString(string: now, attributes: [.font: Theme.meta(), .foregroundColor: Theme.t3, .paragraphStyle: paragraph])
        setAccessibilityLabel([entry.title, details(of: entry)].filter { !$0.isEmpty }.joined(separator: String(localized: "，")))
        needsDisplay = true
        needsLayout = true
    }

    /// The model, the effort and the time, those known.
    private func details(of entry: AgentEntry) -> String {
        [entry.model, entry.effort, entry.time].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// Two lines of what it said at most.
    private func saidHeight(width: CGFloat) -> CGFloat {
        guard said.length > 0 else { return 0 }
        let height = said.boundingRect(with: CGSize(width: max(1, width - Self.textLeft - Self.padding), height: 1000),
                                       options: [.usesLineFragmentOrigin]).height
        return min(Self.line * 2, ceil(height / Self.line) * Self.line)
    }

    func height(width: CGFloat) -> CGFloat {
        let said = saidHeight(width: width)
        return Self.padding + Self.head + (said > 0 ? 4 + said : 0) + Self.padding
    }

    override func hoverChanged() {
        fill.fill = hovering ? Theme.sel : .clear
        needsDisplay = true
    }

    override func layout() {
        super.layout()
        fill.frame = bounds
        face.frame = CGRect(x: Self.avatarLeft, y: Self.padding + (Self.head - Self.avatar) / 2, width: Self.avatar, height: Self.avatar)
        dot.frame = CGRect(x: bounds.width - Self.padding - Theme.iconSize, y: Self.padding + (18 - Theme.iconSize) / 2,
                             width: Theme.iconSize, height: Theme.iconSize)
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let entry else { return }
        let left = Self.textLeft, width = max(0, bounds.width - left - Self.padding)
        let title = LineText.string(entry.title, font: Theme.ui(.medium), color: Theme.t1)
        LineText.draw(title, in: CGRect(x: left, y: Self.padding, width: max(0, dot.frame.minX - 8 - left), height: 18))
        // The harness's mark, then the model, the effort and the time, as quiet as the time.
        let markY = Self.padding + 18 + (16 - Self.mark) / 2
        HarnessIcon.image(agent: entry.agent, size: Self.mark, color: Theme.t3).draw(in: CGRect(x: left, y: markY, width: Self.mark, height: Self.mark))
        let detailLeft = left + Self.mark + 5
        LineText.draw(LineText.string(details(of: entry), font: Theme.meta(), color: Theme.t3),
                      in: CGRect(x: detailLeft, y: Self.padding + 18, width: max(0, bounds.width - detailLeft - Self.padding), height: 16))
        let height = saidHeight(width: bounds.width)
        guard height > 0 else { return }
        said.draw(with: CGRect(x: left, y: Self.padding + Self.head + 4, width: width, height: height), options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
    }

    override func press() { onPress?() }
    override func menu(for event: NSEvent) -> NSMenu? { onMenu?() }
}
