import AppKit
import OrZenKit

/// What can be done with one of your messages: copy it, send it again from there, edit it and send
/// that instead, or branch a new conversation that ends with this turn (`AppModel.startOver`).
/// Going back asks first only when the Host keeps snapshots of the folder and would put files
/// back: the review shows the turns that fold away and the files.
@MainActor
enum MessageMenu {
    /// `joined`: sent into a turn already running, which going back would undo whole: only copied.
    static func make(app: AppModel, target: MessageTarget, faded: Bool, joined: Bool = false, window: NSWindow?) -> NSMenu? {
        guard let host = app.host(target.host) else { return nil }
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.addItem(ActionItem(String(localized: "拷贝")) {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(target.text, forType: .string)
        })
        guard !joined else { return menu }
        menu.addItem(.separator())
        let actions = app.messageActions(target, faded: faded)
        let edit = ActionItem(String(localized: "编辑后重来")) { app.editing = target }
        let again = ActionItem(String(localized: "从这里重来")) { startOver(app: app, host: host, target: target, text: target.text, attachments: target.attachments.map(\.id), in: window) }
        let fork = ActionItem(String(localized: "从这里分出新对话")) { app.branch(target) }
        for item in [edit, again] {
            item.isEnabled = actions.startOver
            if !item.isEnabled { item.toolTip = faded ? String(localized: "已回退的轮次不能接着做") : String(localized: "先停止这个对话") }
        }
        // The Host branches only from a turn that has finished.
        fork.isEnabled = actions.branch
        for item in [edit, again, fork] { menu.addItem(item) }
        return menu
    }

    /// Goes back to before the turn, sending `text` in its place when given.
    static func startOver(app: AppModel, host: HostModel, target: MessageTarget, text: String?, attachments: [String], in window: NSWindow?,
                          going: @escaping @MainActor () -> Void = {}, went: @escaping @MainActor (Bool) -> Void = { _ in }) {
        app.startOver(target, text: text, attachments: attachments, ask: { files in
            await RewindReview.present(host: host, target: target, files: files, window: window)
        }, going: going, went: went)
    }
}
