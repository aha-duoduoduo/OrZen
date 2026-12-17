import Foundation
import Observation
import OrZenKit

@MainActor @Observable
final class WindowState {
    var picked: Set<Selection> = []
    var paletteOpen = false
    /// Another machine's folders, over the window: this Mac's own panel cannot see them.
    var choosingFolder: FolderRequest?
    var hovered: Selection?
    var renaming: Selection?
    var renamingProject: ProjectRef?
    var findOnOpen: (id: String, query: String)?

    func rename(_ target: Selection, in app: AppModel) {
        guard case .conversation(let key, let id) = target, let conversation = app.host(key)?.conversations[id] else { return }
        let group = conversation.archivedAt != nil ? SidebarRow.archiveId : SidebarModel.groupId(host: key, conversation)
        if app.groupChoices[group] == false || conversation.archivedAt != nil { app.groupChoices[group] = true }
        renaming = target
    }
}
