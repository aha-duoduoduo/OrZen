import Foundation
import Observation
import OrZenKit

/// The main window's own state, beside the app's: the rows picked or renamed in the sidebar, the
/// row under the pointer, the palette and another machine's folders over the window, and words to
/// find once a conversation opens. The window makes it and hands it to its parts.
@MainActor @Observable
final class WindowState {
    /// Conversations picked with ⌘ or ⇧ in the sidebar, the open one among them, for the row
    /// menu to act on together; opening another lets them go.
    var picked: Set<Selection> = []
    var paletteOpen = false
    /// Another machine's folders, over the window: this Mac's own panel cannot see them.
    var choosingFolder: FolderRequest?
    /// The conversation the pointer rests on in the sidebar; its transcript is built ahead.
    var hovered: Selection?
    /// The conversation whose title is being edited in the sidebar.
    var renaming: Selection?
    /// The project whose name is being edited in the sidebar.
    var renamingProject: ProjectRef?
    /// Words to find in a conversation once it opens, as a message found by ⌘K has them.
    var findOnOpen: (id: String, query: String)?

    /// Edits a conversation's title in its sidebar row, opening the row's group first.
    func rename(_ target: Selection, in app: AppModel) {
        guard case .conversation(let key, let id) = target, let conversation = app.host(key)?.conversations[id] else { return }
        let group = conversation.archivedAt != nil ? SidebarRow.archiveId : SidebarModel.groupId(host: key, conversation)
        if app.groupChoices[group] == false || conversation.archivedAt != nil { app.groupChoices[group] = true }
        renaming = target
    }
}
