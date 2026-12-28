import AppKit
import OrZenKit

@MainActor
enum MessageMenu {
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
        fork.isEnabled = actions.branch
        for item in [edit, again, fork] { menu.addItem(item) }
        return menu
    }

    /// Goes back to before the turn, sending `text` in its place when given.
    static func startOver(app: AppModel, host: HostModel, target: MessageTarget, text: String?, attachments: [String], edited: EditedMessage? = nil, in window: NSWindow?,
                          going: @escaping @MainActor () -> Void = {}, went: @escaping @MainActor (Bool) -> Void = { _ in }) {
        app.startOver(target, text: text, attachments: attachments, edited: edited, ask: { preview in
            await RewindReview.present(host: host, target: target, preview: preview, window: window)
        }, going: going, went: went)
    }
}
