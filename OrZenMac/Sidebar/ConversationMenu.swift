import AppKit
import OrZenKit

/// What can be done to a conversation from its row's menu and the 对话 menu: rename it in place,
/// pin it to the top of its project, mark it unread to come back to, choose what it notifies of,
/// archive it out of the list, move it to another folder (its row's menu), set its role in its
/// project, delete it everywhere.
@MainActor
enum ConversationMenu {
    static func make(app: AppModel, ui: WindowState, host: HostModel, id: String, in window: NSWindow?) -> NSMenu? {
        guard let conversation = host.conversations[id] else { return nil }
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(ActionItem(String(localized: "重命名")) { ui.rename(.conversation(host: host.id, id: id), in: app) })
        // A title from what the conversation became, by the Host's titles extension when it runs it.
        if host.offers("titles.regenerate") {
            menu.addItem(ActionItem(String(localized: "重新生成标题")) { host.regenerateTitle(id) })
        }
        if conversation.archivedAt == nil {
            menu.addItem(ActionItem(conversation.pinnedAt == nil ? String(localized: "置顶") : String(localized: "取消置顶")) { togglePin(host: host, id: id, in: window) })
            // Only a finished one is read or not; running, it shows that instead.
            if conversation.status == .idle {
                if conversation.isUnread {
                    menu.addItem(ActionItem(String(localized: "标为已读")) { host.setRead(id, true) })
                } else {
                    menu.addItem(ActionItem(String(localized: "标为未读")) { app.markUnread(host: host, id: id) })
                }
            }
            menu.addItem(notificationsItem(host: host, conversation: conversation))
            menu.addItem(ActionItem(String(localized: "归档")) { toggleArchive(host: host, id: id, in: window) })
        } else {
            menu.addItem(ActionItem(String(localized: "取消归档")) { toggleArchive(host: host, id: id, in: window) })
        }
        if conversation.parentId == nil { menu.addItem(moveItem(app: app, ui: ui, host: host, conversation: conversation)) }
        // What it is responsible for in its project's team.
        if conversation.isProject, conversation.parentId == nil, host.hasTeams {
            menu.addItem(ActionItem(String(localized: "设置角色…")) { TeamSheets.askRole(app: app, host: host, conversation: conversation, in: window) })
        }
        menu.addItem(.separator())
        let delete = ActionItem(String(localized: "删除…")) { confirmDelete(app: app, host: host, id: id, in: window) }
        // The Host refuses to delete a conversation while it runs.
        delete.isEnabled = conversation.status == .idle
        if !delete.isEnabled { delete.toolTip = String(localized: "先停止这个对话") }
        menu.addItem(delete)
        return menu
    }

    /// Several picked at once: what makes sense for all of them together.
    static func make(app: AppModel, ui: WindowState, picked: Set<Selection>, in window: NSWindow?) -> NSMenu {
        let all = picked.compactMap { selection -> (host: HostModel, conversation: Conversation)? in
            guard case .conversation(let key, let id) = selection, let host = app.host(key), let conversation = host.conversations[id] else { return nil }
            return (host, conversation)
        }
        let menu = NSMenu()
        menu.autoenablesItems = false
        let unread = all.filter { $0.conversation.isUnread && $0.conversation.status == .idle }
        if !unread.isEmpty {
            menu.addItem(ActionItem(String(localized: "标为已读")) { for (host, conversation) in unread { host.setRead(conversation.id, true) } })
        }
        let shown = all.filter { $0.conversation.archivedAt == nil }
        if !shown.isEmpty {
            menu.addItem(ActionItem(String(localized: "归档 \(shown.count) 个对话")) {
                archive(shown, true, in: window)
                ui.picked = []
            })
        }
        menu.addItem(.separator())
        let idle = all.filter { $0.conversation.status == .idle }
        let delete = ActionItem(String(localized: "删除 \(all.count) 个对话…")) { confirmDelete(app: app, ui: ui, all, in: window) }
        // The Host refuses to delete a conversation while it runs.
        delete.isEnabled = idle.count == all.count
        if !delete.isEnabled { delete.toolTip = String(localized: "先停止正在运行的对话") }
        menu.addItem(delete)
        return menu
    }

    /// 通知: what it notifies of, the one it has ticked.
    private static func notificationsItem(host: HostModel, conversation: Conversation) -> NSMenuItem {
        let item = NSMenuItem(title: String(localized: "通知"), action: nil, keyEquivalent: "")
        let menu = NSMenu()
        menu.autoenablesItems = false
        let current = NotificationChoice(conversation)
        for choice in NotificationChoice.allCases {
            let option = ActionItem(choice.title) { host.setNotifications(conversation.id, choice) }
            option.state = choice == current ? .on : .off
            menu.addItem(option)
        }
        item.submenu = menu
        return item
    }

    /// Another project on its machine, or any folder there: the conversation works there from now
    /// on, its agents' sessions with it. A chat leaves its folder behind, emptied or moved into the
    /// project. Or a project or folder on another machine, each under its name: the conversation
    /// goes there and is gone here. Only when it is not running.
    private static func moveItem(app: AppModel, ui: WindowState, host: HostModel, conversation: Conversation) -> NSMenuItem {
        let item = NSMenuItem(title: String(localized: "移到"), action: nil, keyEquivalent: "")
        let menu = NSMenu()
        menu.autoenablesItems = false
        let others = otherMachines(app: app, from: host)
        if !others.isEmpty { menu.addItem(.sectionHeader(title: host.name)) }
        let move = { (cwd: String) in app.move(host: host, id: conversation.id, to: cwd) }
        for cwd in host.projectsToMoveTo(from: conversation.projectPath) { menu.addItem(ActionItem(host.placeName(cwd)) { move(cwd) }) }
        menu.addItem(ActionItem(String(localized: "其他文件夹…")) {
            FolderChoice.ask(ui, host: host.id, start: conversation.isProject ? conversation.cwd : nil) { move($0) }
        })
        for other in others {
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: other.name))
            // A machine without the conversation's agent lists the ones it has, each opening its
            // folders: the conversation runs on the one chosen there.
            guard let substitutes = other.substitutes(for: conversation.agent) else {
                for item in folderItems(ui: ui, on: other, { app.transfer(host: host, id: conversation.id, to: other, cwd: $0) }) { menu.addItem(item) }
                continue
            }
            if substitutes.isEmpty {
                let none = NSMenuItem(title: String(localized: "没有可用的 Agent"), action: nil, keyEquivalent: "")
                none.isEnabled = false
                menu.addItem(none)
            }
            for agent in substitutes {
                let byAgent = NSMenuItem(title: agent.name, action: nil, keyEquivalent: "")
                let folders = NSMenu()
                folders.autoenablesItems = false
                for item in folderItems(ui: ui, on: other, { app.transfer(host: host, id: conversation.id, to: other, cwd: $0, agent: agent.id) }) { folders.addItem(item) }
                byAgent.submenu = folders
                menu.addItem(byAgent)
            }
        }
        item.submenu = menu
        // The Host refuses to move a conversation while it runs.
        item.isEnabled = conversation.status == .idle
        if !item.isEnabled { item.toolTip = String(localized: "先停止这个对话") }
        return item
    }

    /// Another machine's recent projects and any folder there, to send a conversation to.
    private static func folderItems(ui: WindowState, on machine: HostModel, _ go: @escaping (String) -> Void) -> [NSMenuItem] {
        machine.projectsToMoveTo(from: "").map { cwd in ActionItem(machine.placeName(cwd)) { go(cwd) } }
            + [ActionItem(String(localized: "其他文件夹…")) { FolderChoice.ask(ui, host: machine.id, start: nil) { go($0) } }]
    }

    /// The machines a conversation can go to from its own: connected, while its Host moves
    /// conversations between machines.
    static func otherMachines(app: AppModel, from host: HostModel) -> [HostModel] {
        guard host.offers("moves.transfer") else { return [] }
        return app.hosts.filter { $0 !== host && $0.isConnected && $0.connection.hostId != nil }
    }

    /// Archives or brings back several at once; one ⌘Z puts them all back.
    private static func archive(_ all: [(host: HostModel, conversation: Conversation)], _ archiving: Bool, in window: NSWindow?) {
        for (host, conversation) in all { host.archive(conversation.id, archiving) }
        undoable(archiving ? String(localized: "归档") : String(localized: "取消归档"), in: window) { archive(all, !archiving, in: window) }
    }

    private static func confirmDelete(app: AppModel, ui: WindowState, _ all: [(host: HostModel, conversation: Conversation)], in window: NSWindow?) {
        let alert = NSAlert()
        alert.messageText = String(localized: "删除 \(all.count) 个对话？")
        alert.informativeText = String(localized: "对话和它们的子代理会从所有设备上删除，各 Agent 里保存的会话也一起删除；工作目录里的文件不受影响。")
        let delete = alert.addButton(withTitle: String(localized: "删除"))
        delete.hasDestructiveAction = true
        alert.addButton(withTitle: String(localized: "取消")).keyEquivalent = "\u{1b}"
        let run = { (response: NSApplication.ModalResponse) in
            guard response == .alertFirstButtonReturn else { return }
            if all.contains(where: { app.selection == .conversation(host: $0.host.id, id: $0.conversation.id) }) { app.selection = .new }
            ui.picked = []
            Task {
                for (host, conversation) in all {
                    do { try await host.delete(conversation.id) } catch { app.lastError = error.localizedDescription }
                }
            }
        }
        if let window { alert.beginSheetModal(for: window, completionHandler: run) } else { run(alert.runModal()) }
    }

    static func togglePin(host: HostModel, id: String, in window: NSWindow? = nil) {
        guard let conversation = host.conversations[id] else { return }
        let pinning = conversation.pinnedAt == nil
        host.pin(id, pinning)
        undoable(pinning ? String(localized: "置顶") : String(localized: "取消置顶"), in: window) { togglePin(host: host, id: id, in: window) }
    }

    static func toggleArchive(host: HostModel, id: String, in window: NSWindow? = nil) {
        guard let conversation = host.conversations[id] else { return }
        let archiving = conversation.archivedAt == nil
        host.archive(id, archiving)
        undoable(archiving ? String(localized: "归档") : String(localized: "取消归档"), in: window) { toggleArchive(host: host, id: id, in: window) }
    }

    /// ⌘Z, and the Edit menu's “撤销…”, put it back; undone, it is redone the same way. The
    /// window's own list of undos, the one the Edit menu reads.
    private static func undoable(_ name: String, in window: NSWindow?, _ action: @escaping @MainActor () -> Void) {
        let window = window ?? NSApp.keyWindow ?? NSApp.mainWindow ?? NSApp.windows.first { $0.isVisible && $0.canBecomeMain }
        guard let manager = window?.undoManager else { return }
        manager.registerUndo(withTarget: NSApp) { _ in MainActor.assumeIsolated { action() } }
        manager.setActionName(name)
    }

    /// Every conversation started in a project's folder, archived ones too, and their agents'
    /// sessions; the folder and its files stay.
    /// A project's row: its team, rename it, delete it.
    static func project(app: AppModel, ui: WindowState, host: String, cwd: String, in window: NSWindow?) -> NSMenu {
        let menu = NSMenu()
        if let model = app.host(host), model.hasTeams {
            menu.addItem(ActionItem(String(localized: "团队…")) { TeamSheets.showTeam(app: app, host: model, cwd: cwd, in: window) })
        }
        menu.addItem(ActionItem(String(localized: "重命名")) { ui.renamingProject = ProjectRef(host: host, cwd: cwd) })
        menu.addItem(.separator())
        menu.addItem(ActionItem(String(localized: "删除项目…")) {
            guard let model = app.host(host) else { return }
            confirmDeleteProject(app: app, ui: ui, host: model, cwd: cwd, in: window)
        })
        return menu
    }

    static func confirmDeleteProject(app: AppModel, ui: WindowState, host: HostModel, cwd: String, in window: NSWindow?) {
        let alert = NSAlert()
        alert.messageText = String(localized: "删除项目“\(host.placeName(cwd))”？")
        alert.informativeText = String(localized: "项目里的全部对话（包括归档里的）会从所有设备上删除，各 Agent 里保存的会话也一起删除；文件夹和里面的文件不受影响。")
        let delete = alert.addButton(withTitle: String(localized: "删除"))
        delete.hasDestructiveAction = true
        alert.addButton(withTitle: String(localized: "取消")).keyEquivalent = "\u{1b}"
        let run = { (response: NSApplication.ModalResponse) in
            guard response == .alertFirstButtonReturn else { return }
            if case .conversation(let key, let id) = app.selection, key == host.id, host.conversations[id]?.cwd == cwd { app.selection = .new }
            ui.picked = []
            Task {
                do { try await host.deleteProject(cwd) } catch { app.lastError = error.localizedDescription }
            }
        }
        if let window { alert.beginSheetModal(for: window, completionHandler: run) } else { run(alert.runModal()) }
    }

    static func confirmDelete(app: AppModel, host: HostModel, id: String, in window: NSWindow?) {
        guard let conversation = host.conversations[id] else { return }
        let alert = NSAlert()
        let title = conversation.title.isEmpty ? String(localized: "新对话") : conversation.title
        alert.messageText = String(localized: "删除“\(title)”？")
        alert.informativeText = String(localized: "对话和它的子代理会从所有设备上删除，各 Agent 里保存的会话也一起删除；工作目录里的文件不受影响。")
        let delete = alert.addButton(withTitle: String(localized: "删除"))
        delete.hasDestructiveAction = true
        alert.addButton(withTitle: String(localized: "取消")).keyEquivalent = "\u{1b}"
        let run = { (response: NSApplication.ModalResponse) in
            guard response == .alertFirstButtonReturn else { return }
            if app.selection == .conversation(host: host.id, id: id) { app.selection = .new }
            Task {
                do { try await host.delete(id) } catch { app.lastError = error.localizedDescription }
            }
        }
        if let window { alert.beginSheetModal(for: window, completionHandler: run) } else { run(alert.runModal()) }
    }
}
