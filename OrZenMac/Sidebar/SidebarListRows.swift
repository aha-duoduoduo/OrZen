import AppKit
import OrZenKit

extension SidebarController {
    // MARK: The list's rows

    /// A click opens the conversation, at its first answer not read yet when one ended since it
    /// was read (`AppModel.open`); with ⌘ it is added to or taken from the picked ones, with ⇧ the
    /// ones from the open one to it are picked, in the order the sidebar lists them.
    private func press(_ row: Selection, keys: NSEvent.ModifierFlags) {
        if keys.contains(.command) {
            var picked = ui.picked
            if picked.isEmpty, case .conversation = app.selection { picked.insert(app.selection) }
            if picked.contains(row) { picked.remove(row) } else { picked.insert(row) }
            ui.picked = picked
        } else if keys.contains(.shift) {
            let listed = rows.compactMap { row -> Selection? in
                if case .conversation(let host, let id, _, _) = row { return .conversation(host: host, id: id) }
                return nil
            }
            guard let from = listed.firstIndex(of: app.selection), let to = listed.firstIndex(of: row) else {
                app.open(row)
                return
            }
            ui.picked = Set(listed[min(from, to)...max(from, to)])
        } else {
            ui.picked = []
            app.open(row)
        }
    }

    func numberOfRows(in tableView: NSTableView) -> Int { rows.count }

    func tableView(_ tableView: NSTableView, heightOfRow row: Int) -> CGFloat { rows[row] == .spacer ? fill : rows[row].height }

    func tableView(_ tableView: NSTableView, shouldSelectRow row: Int) -> Bool { false }

    func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row index: Int) -> NSView? {
        let row = rows[index]
        let cell: SidebarCell
        switch row {
        case .empty: cell = reuse(EmptyCell.self)
        case .spacer: cell = reuse(SidebarCell.self)
        case .day(let day, _, _, _):
            // A day folds as the archive does, and has no more than it: no menu, no new conversation.
            let header = reuse(GroupCell.self)
            header.onToggle = { [weak self] open in self?.toggle(SidebarRow.dayId(day), open) }
            header.onNew = nil
            header.onMenu = nil
            header.onRename = nil
            cell = header
        case .group(let host, let key, _, _, _):
            let header = reuse(GroupCell.self)
            header.onToggle = { [weak self] open in self?.toggle(SidebarModel.groupId(host: host, key: key), open) }
            header.onNew = { [weak self] in self?.app.newConversation(host: host, cwd: .some(key)) }
            header.onMenu = { [weak self] in
                guard let self else { return nil }
                return ConversationMenu.project(app: self.app, ui: self.ui, host: host, cwd: key, in: self.view.window)
            }
            header.onRename = { [weak self] name in
                self?.ui.renamingProject = nil
                if let name { self?.app.host(host)?.renameProject(key, to: name) }
            }
            cell = header
        case .chats:
            let header = reuse(GroupCell.self)
            header.onToggle = { [weak self] open in self?.toggle(SidebarRow.chatsId, open) }
            // The chats have no menu: they are not a folder. A new one starts on the machine the
            // list shows, or the one last used.
            header.onNew = { [weak self] in self?.app.newConversation(host: self?.app.listScope, cwd: .some(nil)) }
            header.onMenu = nil
            header.onRename = nil
            cell = header
        case .archive:
            let header = reuse(GroupCell.self)
            header.onToggle = { [weak self] open in self?.toggle(SidebarRow.archiveId, open) }
            header.onNew = nil
            header.onMenu = nil
            header.onRename = nil
            cell = header
        case .conversation(let host, let id, _, _):
            let item = reuse(ConversationCell.self)
            item.onPress = { [weak self] keys in self?.press(.conversation(host: host, id: id), keys: keys) }
            item.onRest = { [weak self] in
                guard let self, CACurrentMediaTime() - self.listMovedAt > 0.3 else { return }
                self.ui.hovered = .conversation(host: host, id: id)
            }
            item.onMenu = { [weak self] in
                guard let self, let model = self.app.host(host) else { return nil }
                // A row among several picked speaks for all of them.
                if self.ui.picked.count > 1, self.ui.picked.contains(.conversation(host: host, id: id)) {
                    return ConversationMenu.make(app: self.app, ui: self.ui, picked: self.ui.picked, in: self.view.window)
                }
                return ConversationMenu.make(app: self.app, ui: self.ui, host: model, id: id, in: self.view.window)
            }
            item.onRename = { [weak self] title in
                self?.ui.renaming = nil
                if let title { self?.app.host(host)?.rename(id, to: title) }
            }
            // A reused row keeps no number from another.
            let number = rows[..<index].reduce(1) { count, row in if case .conversation = row { count + 1 } else { count } }
            item.jump = hinting && number <= 9 ? number : nil
            cell = item
        case .more(let group, _, _, _), .less(let group):
            let fold = reuse(FoldCell.self)
            fold.onPress = { [weak self] in self?.unfold(group, !(self?.app.unfolded.contains(group) ?? false)) }
            cell = fold
        }
        cell.configure(row, app: app, ui: ui, now: TimeText.minute())
        // A row coming in, made in the update or on the pass after it (the table makes some once
        // the rows have moved): it fades in when its turn comes, once.
        if let time = appearing.removeValue(forKey: index), time.start + time.length > CACurrentMediaTime() {
            fadeIn(cell, from: time.start, over: time.length)
        }
        return cell
    }

    private func reuse<Cell: SidebarCell>(_ type: Cell.Type) -> Cell {
        let identifier = NSUserInterfaceItemIdentifier(String(describing: type))
        if let cell = table.makeView(withIdentifier: identifier, owner: nil) as? Cell { return cell }
        let cell = Cell(frame: .zero)
        cell.identifier = identifier
        return cell
    }
}
