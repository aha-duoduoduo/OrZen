import AppKit
import OrZenKit

/// The composer's choices: where the conversation runs (at the window's top right), the agent and
/// model, the permission mode, the reasoning effort and fast mode (from the composer).
extension ComposerView {
    // MARK: Location

    var folder: String? { isNew ? app.draft.cwd : (conversation?.isProject == true ? conversation?.projectPath : nil) }

    /// The project, or the chats; the machine is said under the pointer.
    var locationText: String { host?.placeName(folder) ?? HostModel.placeName(folder) }

    func locationMenu() -> NSMenu {
        let menu = NSMenu()
        menu.autoenablesItems = false
        if app.hosts.count > 1 {
            menu.addItem(.header(String(localized: "主机")))
            for machine in app.hosts {
                let item = ActionItem(machine.name, checked: app.draft.host == machine.id) { [weak self] in
                    self?.app.newConversation(host: machine.id, cwd: .some(nil))
                }
                item.isEnabled = machine.isConnected
                menu.addItem(item)
            }
            menu.addItem(.separator())
        }
        let folders = host?.recentProjects ?? []
        if !folders.isEmpty {
            menu.addItem(.header(String(localized: "最近的项目")))
            for path in folders {
                menu.addItem(ActionItem(host?.placeName(path) ?? HostModel.placeName(path), checked: app.draft.cwd == path) { [weak self] in
                    self?.app.choosePlace(path)
                })
            }
            menu.addItem(.separator())
        }
        menu.addItem(ActionItem(String(localized: "选择文件夹…")) { [weak self] in self?.chooseFolder() })
        menu.addItem(ActionItem(String(localized: "不选项目（聊天）"), checked: app.draft.cwd == nil) { [weak self] in self?.app.choosePlace(nil) })
        return menu
    }

    /// This Mac's own panel here; another machine's folders over the window, as the palette opens.
    func chooseFolder() {
        FolderChoice.ask(ui, host: app.draft.host, start: app.draft.cwd) { [app] path in app.choosePlace(path) }
    }

    // MARK: Agent, model, effort and permission (`ComposerSettings`, shared with the phone)

    var settings: ComposerSettings { ComposerSettings(app: app, host: host, conversation: isNew ? nil : conversation) }

    var permissionId: String? { settings.permissionId }
    func nextPermission() { settings.nextPermission() }
    func setPermission(_ id: String) { settings.setPermission(id) }
    var modelId: String? { settings.modelId }
    var shownEffort: String? { settings.shownEffort }
    var efforts: [String]? { settings.efforts }
    var fastNote: String? { settings.fastNote }
    var fastOn: Bool { settings.fastOn }
    func toggleFast() { settings.toggleFast() }

    func choose(agent: String, model: String?) { settings.choose(agent: agent, model: model) }
    func choose(effort: String?) { settings.choose(effort: effort) }

    // MARK: At the top right

    /// Fills the controls at the window's top right: where, and the agent's notes.
    func refreshTopControls() {
        let controls = topControls
        let location = controls.location
        location.text = locationText
        // In the title's gray and a little heavier, so the row's two ends weigh alike.
        location.strong = true
        location.icon = folder == nil ? "bubble.left" : "folder"
        // A project's own mark, as the sidebar shows it, once it is found.
        location.mark = folder.flatMap { folder in host.flatMap { ProjectIcons.shared.mark(host: $0, cwd: folder) } }
        // On the new-conversation page it chooses where the conversation starts.
        location.opensMenu = isNew
        let place = isNew ? app.draft.cwd : conversation?.cwd
        set(\.toolTip, of: location, [app.hosts.count > 1 ? host?.name : nil, place].compactMap { $0 }.joined(separator: " · "))
        let notes = (conversation?.agentStatus ?? [:]).sorted { $0.key < $1.key }.map(\.value)
        set(\.isHidden, of: controls.status, notes.isEmpty)
        set(\.toolTip, of: controls.status, notes.isEmpty ? nil : notes.joined(separator: "\n"))
        controls.status.setAccessibilityLabel(notes.joined(separator: String(localized: "，")))
        controls.changed()
    }
}
