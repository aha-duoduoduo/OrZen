import AppKit
import OrZenKit

/// ⌘K over the whole window: find a conversation by its title or its project's name, or run an
/// action. The list is worked out only when the query changes, and its rows draw their own text,
/// as the sidebar's do. Keys read the list as it is when they are pressed. Message text is
/// searched only when asked, on every machine that can, a page at a time; a message found opens
/// with its words found in it.
@MainActor
final class PaletteView: OverlayView, NSTextFieldDelegate {
    private let app: AppModel
    private let ui: WindowState
    private let icon = SymbolView(symbol: "magnifyingglass", size: 13, color: Theme.t3)
    private let field = NSTextField()
    private let topLine = Hairline()
    private let scroll = NSScrollView()
    private let list = FlippedView()
    /// Projects whose names were found, above the conversations: one chosen is shown in the sidebar.
    private var projects: [PaletteEntry] = []
    private var conversations: [PaletteEntry] = []
    /// Message text: the row that searches it, then what was found.
    private var texts: [PaletteEntry] = []
    private var actions: [PaletteEntry] = []
    private var textSearch: Task<Void, Never>?
    /// Where each machine's search of message text goes on from.
    private var cursors: [String: Int] = [:]
    private var index = 0
    private var rows: [PaletteRow] = []
    private var headers: [SectionLabel] = []
    private var rest: Timer?

    static let width: CGFloat = 600
    /// A project's mark, 14 wide, centered here; its name after it, as the sidebar spaces them.
    private static let markCenter: CGFloat = 19
    private static let markedLeading: CGFloat = 34
    private static let searchHeight: CGFloat = 52
    /// The list grows with what it holds, up to this.
    private static let listHeight: CGFloat = 460
    private var contentHeight: CGFloat = 0

    init(app: AppModel, ui: WindowState) {
        self.app = app
        self.ui = ui
        super.init(width: Self.width)

        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.font = .systemFont(ofSize: 15)
        field.placeholderString = String(localized: "搜索对话或操作")
        field.cell?.isScrollable = true
        field.cell?.wraps = false
        field.delegate = self
        field.setAccessibilityLabel(String(localized: "搜索对话或操作"))

        scroll.documentView = list
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.automaticallyAdjustsContentInsets = false
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: scroll.contentView)

        for view in [icon, field, topLine, scroll] as [NSView] { box.addSubview(view) }
        search()
    }
    required init?(coder: NSCoder) { fatalError() }

    /// Puts the caret in the field; the view must be in the window.
    func focus() { window?.makeFirstResponder(field) }

    // MARK: Layout

    /// The list up to the room the window has under the field.
    private func listHeight(room: CGFloat) -> CGFloat {
        min(Self.listHeight, max(120, room - Self.searchHeight - 1), contentHeight)
    }

    override var tallest: CGFloat { Self.searchHeight + 1 + Self.listHeight }

    override func panelHeight(room: CGFloat) -> CGFloat {
        let listHeight = listHeight(room: room)
        return Self.searchHeight + (listHeight > 0 ? 1 + listHeight : 0)
    }

    override func layoutContent() {
        let listHeight = max(0, box.bounds.height - Self.searchHeight - 1)
        // The magnifier and the field, on the same edges as the rows' text: 8 for the list's
        // padding and 12 for the row's. No key written for closing it: Escape and a click outside
        // do, as for any panel (an “esc” in Chinese, or ⎋ that reads as reload, was in the way).
        let middle = Self.searchHeight / 2
        icon.frame = CGRect(x: 20, y: middle - 8, width: icon.fittingWidth, height: 16)
        let fieldHeight = field.intrinsicContentSize.height
        // The field draws its text 2 in from its edge.
        let fieldX = icon.frame.maxX + 10 - 2
        field.frame = CGRect(x: fieldX, y: middle - fieldHeight / 2, width: box.bounds.width - 20 - fieldX, height: fieldHeight)
        topLine.isHidden = listHeight == 0
        topLine.frame = CGRect(x: 0, y: Self.searchHeight, width: box.bounds.width, height: 1)
        scroll.frame = CGRect(x: 0, y: topLine.frame.maxY, width: box.bounds.width, height: listHeight)
        placeRows()
    }

    /// VStack(spacing: 2), padded 8: a section's label (28 high), then its rows (40 high).
    private func placeRows() {
        var y: CGFloat = 8
        var placed: [NSView] = []
        let width = box.bounds.width - 16
        func add(_ view: NSView, height: CGFloat) {
            if !placed.isEmpty { y += 2 }
            view.frame = CGRect(x: 8, y: y, width: width, height: height)
            y += height
            placed.append(view)
        }
        var next = 0
        for (section, entries) in sections where !entries.isEmpty {
            let label = headers.first { $0.text == section }!
            add(label, height: 28)
            for _ in entries {
                add(rows[next], height: 40)
                next += 1
            }
        }
        let height = placed.isEmpty ? 0 : y + 8
        list.frame = CGRect(x: 0, y: 0, width: box.bounds.width, height: max(height, min(Self.listHeight, height)))
        if height != contentHeight {
            contentHeight = height
            needsLayout = true
        }
        updateFade()
    }

    @objc private func scrolled() { updateFade() }

    /// Rows running on past the panel's foot fade out there, as the sidebar's do, rather than
    /// meet its edge; with the end in sight, none do.
    private func updateFade() {
        scroll.wantsLayer = true
        guard let layer = scroll.layer, layer.bounds.height > 0 else { return }
        let more = scroll.contentView.bounds.maxY < list.frame.height - 1
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if more {
            let fade = (layer.mask as? CAGradientLayer) ?? CAGradientLayer()
            if layer.mask !== fade {
                fade.colors = [NSColor.black, .black, .clear].map(\.cgColor)
                // The scroll view's layer is flipped: (0.5, 0) is the top edge.
                fade.startPoint = CGPoint(x: 0.5, y: 0)
                fade.endPoint = CGPoint(x: 0.5, y: 1)
                layer.mask = fade
            }
            fade.frame = layer.bounds
            let height = layer.bounds.height
            fade.locations = [0, NSNumber(value: Double(max(0, (height - 24) / height))), 1]
        } else if layer.mask != nil {
            layer.mask = nil
        }
        CATransaction.commit()
    }

    // MARK: Results

    private func search() {
        let query = field.stringValue.trimmingCharacters(in: .whitespaces)
        let words = SearchText.fold(query)
        var found: [(entry: SearchEntry, host: HostModel)] = []
        // The conversation already open is not offered: going to it would change nothing.
        let open = app.current.map { ($0.host.id, $0.id) }
        for host in app.hosts {
            found += host.search(words, limit: 9).filter { !(open?.0 == host.id && open?.1 == $0.id) }.map { ($0, host) }
        }
        found.sort { $0.entry.precedes($1.entry) }
        let shown = found.prefix(8).compactMap { entry, host in host.conversations[entry.id].map { (conversation: $0, host: host) } }
        // Where each one is, only when they are not all in one place; the machine too when they
        // are on more than one.
        func place(_ conversation: Conversation, _ host: HostModel) -> String {
            host.placeName(conversation.isProject ? conversation.projectPath : nil)
        }
        let machines = Set(shown.map(\.host.id)).count > 1
        let places = Set(shown.map { "\($0.host.id)|\(place($0.conversation, $0.host))" }).count > 1
        // Where you are already goes without saying: the open conversation's place, or the one
        // the new page is set to.
        let here: String? = app.current.map { current in current.conversation.map { "\(current.host.id)|\(place($0, current.host))" } ?? "" }
            ?? "\(app.draft.host)|\(app.host(app.draft.host)?.placeName(app.draft.cwd) ?? HostModel.placeName(app.draft.cwd))"
        conversations = shown.map { conversation, host in
            let elsewhere = "\(host.id)|\(place(conversation, host))" != here
            // One found by its project's name says the name, to show what was found.
            let byPlace = !words.isEmpty && !SearchText.contains(SearchText.fold(conversation.title), words)
            let detail = !byPlace && (!places || !elsewhere) ? "" : machines ? "\(host.name) · \(place(conversation, host))" : place(conversation, host)
            let target = Selection.conversation(host: host.id, id: conversation.id)
            return PaletteEntry(title: conversation.title.isEmpty ? String(localized: "新对话") : conversation.title,
                                detail: detail, time: TimeText.ago(conversation.activityAt, now: TimeText.minute()), glyph: SidebarModel.glyph(conversation),
                                shortcut: nil, target: target, match: query) { [app] in app.selection = target }
        }
        // Projects whose names have the words; with them on more than one machine, each says its own.
        let named = app.projects(matching: words, limit: 4)
        let spread = Set(named.map(\.host)).count > 1
        projects = named.compactMap { project in
            guard let host = app.host(project.host) else { return nil }
            return PaletteEntry(title: host.placeName(project.cwd), detail: spread ? host.name : "",
                                icon: "folder", logo: ProjectIcons.shared.mark(host: host, cwd: project.cwd), glyph: nil, shortcut: nil,
                                target: nil, match: query, detailSymbol: host.machineSymbol) { [app] in app.locate(project) }
        }
        let all = commands
        actions = query.isEmpty ? Array(all.prefix(4)) : all.filter { SearchText.contains(SearchText.fold($0.title), words) }
            .map { var action = $0; action.match = query; return action }
        textSearch?.cancel()
        cursors = [:]
        texts = query.isEmpty || !app.hosts.contains(where: { $0.offers("library.searchPage") }) ? [] : [note(String(localized: "搜索正文“\(query)”")) { [weak self] in
            self?.searchTexts(query, more: false)
        }]
        index = 0
        rebuild()
    }

    private var entries: [PaletteEntry] { projects + conversations + texts + actions }

    private var sections: [(String, [PaletteEntry])] {
        [(String(localized: "项目"), projects), (String(localized: "对话"), conversations), (String(localized: "正文"), texts), (String(localized: "操作"), actions)]
    }

    /// A row of the message-text group that does something, or only says something, and leaves
    /// the palette open.
    private func note(_ title: String, run: @escaping () -> Void = {}) -> PaletteEntry {
        PaletteEntry(title: title, detail: "", glyph: nil, shortcut: nil, target: nil, keepsOpen: true, run: run)
    }

    /// Message text on every connected machine that can search it, at once; `more` goes on from
    /// where the last page stopped, keeping what it found.
    private func searchTexts(_ query: String, more: Bool) {
        let hosts = app.hosts.filter { $0.isConnected && $0.offers("library.searchPage") && (!more || cursors[$0.id] != nil) }
        let kept = more ? texts.filter { $0.target != nil } : []
        let at = projects.count + conversations.count + kept.count
        texts = kept + [note(String(localized: "正在搜索正文…"))]
        rebuild(keeping: at)
        let pages = hosts.map { host in
            Task { @MainActor [cursors] in
                var params: [String: JSONValue] = ["query": .string(query), "limit": 12]
                if let cursor = cursors[host.id] { params["cursor"] = .number(Double(cursor)) }
                let page: TextPage? = try? await host.request("library.searchPage", params)
                return (host, page)
            }
        }
        textSearch?.cancel()
        // Typing on stops the machines' pages still waiting, with the search.
        textSearch = Task { [weak self] in
            var found: [(entry: PaletteEntry, at: String)] = []
            var next: [String: Int] = [:]
            await withTaskCancellationHandler {
                for task in pages {
                    let (host, page) = await task.value
                    guard let self, let page else { continue }
                    if let cursor = page.cursor { next[host.id] = cursor }
                    found += page.hits.map { (self.entry(for: $0, on: host, query: query), $0.at) }
                }
            } onCancel: {
                for task in pages { task.cancel() }
            }
            guard let self, !Task.isCancelled else { return }
            self.cursors = next
            var shown = kept + found.sorted { $0.at > $1.at }.map(\.entry)
            if !next.isEmpty {
                shown.append(self.note(String(localized: "搜索更早的消息")) { [weak self] in self?.searchTexts(query, more: true) })
            } else if shown.isEmpty {
                shown.append(self.note(String(localized: "正文里没有找到")))
            }
            self.texts = shown
            self.rebuild(keeping: at)
        }
    }

    private func entry(for hit: TextPage.Hit, on host: HostModel, query: String) -> PaletteEntry {
        let target = Selection.conversation(host: host.id, id: hit.conversation.id)
        let title = hit.conversation.title.isEmpty ? String(localized: "新对话") : hit.conversation.title
        return PaletteEntry(title: Self.around(hit.snippet, query), detail: title, time: TimeText.ago(hit.at, now: TimeText.minute()),
                            glyph: nil, shortcut: nil, target: target, match: query, detailSymbol: "bubble.left") { [app, ui] in
            app.selection = target
            ui.findOnOpen = (hit.conversation.id, query)
        }
    }

    /// On one line, the words found near its start: the Host's snippet centers them in a longer one.
    private static func around(_ snippet: String, _ query: String) -> String {
        let flat = snippet.split(whereSeparator: \.isNewline).joined(separator: " ")
        guard let found = flat.range(of: query, options: [.caseInsensitive, .widthInsensitive]) else { return flat }
        let start = flat.index(found.lowerBound, offsetBy: -12, limitedBy: flat.startIndex) ?? flat.startIndex
        return (start > flat.startIndex ? "…" : "") + flat[start...].trimmingCharacters(in: .whitespaces)
    }

    private func rebuild(keeping at: Int? = nil) {
        if let at { index = min(at, max(0, entries.count - 1)) }
        let entries = self.entries
        while rows.count < entries.count {
            let row = PaletteRow(frame: .zero)
            row.onHover = { [weak self, weak row] in
                guard let self, let row, let at = self.rows.firstIndex(where: { $0 === row }) else { return }
                self.highlight(at)
            }
            row.onPress = { [weak self, weak row] in
                guard let self, let row, let at = self.rows.firstIndex(where: { $0 === row }) else { return }
                self.run(at)
            }
            rows.append(row)
            list.addSubview(row)
        }
        for (position, row) in rows.enumerated() {
            row.isHidden = position >= entries.count
            guard position < entries.count else { continue }
            // A project's mark goes before its name, as in the sidebar.
            row.leading = entries[position].logo != nil || entries[position].icon != nil ? Self.markedLeading : 12
            row.iconCenter = Self.markCenter
            row.configure(entries[position], selected: position == index)
        }
        let sections = self.sections
        if headers.isEmpty {
            headers = sections.map { SectionLabel(text: $0.0) }
            for header in headers { list.addSubview(header) }
        }
        for (header, section) in zip(headers, sections) { header.isHidden = section.1.isEmpty }
        placeRows()
        if at == nil { list.scroll(.zero) } else if rows.indices.contains(index) { list.scrollToVisible(rows[index].frame) }
        prefetchSoon()
    }

    private func highlight(_ next: Int) {
        let entries = self.entries
        guard entries.indices.contains(next), next != index else { return }
        if entries.indices.contains(index) { rows[index].configure(entries[index], selected: false) }
        index = next
        rows[index].configure(entries[index], selected: true)
        list.scrollToVisible(rows[index].frame)
        prefetchSoon()
    }

    /// A highlight that stays is likely opened: its conversation is fetched, as resting on a
    /// sidebar row does.
    private func prefetchSoon() {
        rest?.invalidate()
        let entries = self.entries
        guard entries.indices.contains(index), let target = entries[index].target else { return }
        rest = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.ui.hovered = target }
        }
    }

    /// What the menus can do, most used first: the window's, then the open conversation's.
    private var commands: [PaletteEntry] {
        func command(_ title: String, _ shortcut: String?, _ action: Selector) -> PaletteEntry {
            // Sent once the palette has closed, so the window's own responders take it.
            PaletteEntry(title: title, detail: "", glyph: nil, shortcut: shortcut, target: nil) {
                DispatchQueue.main.async { NSApp.sendAction(action, to: nil, from: nil) }
            }
        }
        var list: [PaletteEntry] = []
        // On the new page already, a new conversation would change nothing.
        if app.current != nil {
            list.append(PaletteEntry(title: String(localized: "新对话"), detail: "", glyph: nil, shortcut: "⌘N", target: nil) { [app] in app.newConversation() })
        }
        list += [
            command(String(localized: "设置"), "⌘,", #selector(AppDelegate.showSettings(_:))),
            command(String(localized: "显示或隐藏侧栏"), "⌃⌘S", #selector(MainWindowController.toggleSidebarColumn(_:))),
            command(String(localized: "显示或隐藏卡片"), "⌥⌘I", #selector(MainWindowController.toggleCards(_:)))
        ]
        if let current = app.current, let conversation = current.conversation {
            list.append(command(String(localized: "在对话中查找"), "⌘F", #selector(AppDelegate.findInConversation(_:))))
            list.append(command(String(localized: "新的旁问"), nil, #selector(MainWindowController.newAside(_:))))
            if conversation.status != .idle { list.append(command(String(localized: "停止"), "⌘.", #selector(AppDelegate.stop(_:)))) }
            list.append(command(String(localized: "重命名对话"), nil, #selector(AppDelegate.renameConversation(_:))))
            list.append(command(conversation.pinnedAt == nil ? String(localized: "置顶对话") : String(localized: "取消置顶"), nil, #selector(AppDelegate.togglePin(_:))))
            list.append(command(conversation.archivedAt == nil ? String(localized: "归档对话") : String(localized: "取消归档"), nil, #selector(AppDelegate.toggleArchive(_:))))
        }
        return list
    }

    private func run(_ at: Int) {
        let entries = self.entries
        guard entries.indices.contains(at) else { return }
        if !entries[at].keepsOpen { close() }
        entries[at].run()
    }

    override func close() {
        rest?.invalidate()
        textSearch?.cancel()
        ui.paletteOpen = false
    }

    // MARK: Keys and clicks

    func controlTextDidChange(_ notification: Notification) {
        // Pinyin being composed is not the query yet.
        if (field.currentEditor() as? NSTextView)?.hasMarkedText() == true { return }
        search()
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        switch selector {
        case #selector(NSResponder.moveDown(_:)): highlight(min(index + 1, entries.count - 1))
        case #selector(NSResponder.moveUp(_:)): highlight(max(index - 1, 0))
        case #selector(NSResponder.insertNewline(_:)): run(index)
        case #selector(NSResponder.cancelOperation(_:)): close()
        default: return false
        }
        return true
    }
}

/// One conversation or action in the palette.
struct PaletteEntry {
    var title: String
    var detail: String
    /// A symbol before the title, as the folders of the new page have one.
    var icon: String? = nil
    /// A project's own mark, drawn there in place of the symbol.
    var logo: LogoMark? = nil
    /// At the end, before the state, as a sidebar row has it.
    var time: String? = nil
    var glyph: Glyph?
    var shortcut: String?
    /// The conversation it opens, fetched ahead while it is highlighted.
    var target: Selection?
    /// What was searched for, marked where it was found: in the title, or in the place.
    var match: String?
    /// The mark before the detail: a folder for a conversation's place, a bubble for the
    /// conversation a message is in.
    var detailSymbol = "folder"
    /// Searching message text, or saying it found nothing, keeps the palette open.
    var keepsOpen = false
    var run: () -> Void
}

/// A page of messages found by `library.searchPage`.
private struct TextPage: Decodable, Sendable {
    struct Hit: Decodable, Sendable {
        var conversation: Conversation
        var snippet: String
        var at: String
    }
    var hits: [Hit]
    var cursor: Int?
}
