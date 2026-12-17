import AppKit
import OrZenKit
import SwiftUI

@MainActor
enum TeamSheets {
    static func askRole(app: AppModel, host: HostModel, conversation: Conversation, in window: NSWindow?) {
        Task { @MainActor in
            let lead = await host.coordinatorName(conversation.cwd)
            let alert = NSAlert()
            alert.messageText = String(localized: "设置角色")
            let named = conversation.role ?? conversation.title
            let field = NSTextField(string: named)
            field.placeholderString = String(localized: "角色")
            field.setAccessibilityLabel(String(localized: "角色"))
            let coordinates = NSButton(checkboxWithTitle: String(localized: "协调这个项目的对话"), target: nil, action: nil)
            coordinates.state = conversation.isCoordinator ? .on : .off
            let toggled = Toggled { on in
                let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
                if on, text.isEmpty || text == named { field.stringValue = lead }
                if !on, text == lead, !conversation.isCoordinator { field.stringValue = named }
            }
            coordinates.target = toggled
            coordinates.action = #selector(Toggled.toggle(_:))
            let stack = NSStackView(views: [field, coordinates])
            stack.orientation = .vertical
            stack.alignment = .leading
            stack.spacing = 10
            stack.frame = CGRect(x: 0, y: 0, width: 260, height: 52)
            field.widthAnchor.constraint(equalToConstant: 260).isActive = true
            alert.accessoryView = stack
            alert.addButton(withTitle: String(localized: "保存"))
            alert.addButton(withTitle: String(localized: "取消")).keyEquivalent = "\u{1b}"
            alert.window.initialFirstResponder = field
            let id = conversation.id
            let run = { (response: NSApplication.ModalResponse) in
                _ = toggled
                guard response == .alertFirstButtonReturn else { return }
                let role = field.stringValue, coordinator = coordinates.state == .on
                Task {
                    do { try await host.setRole(id, role: role, coordinator: coordinator) } catch { app.lastError = error.localizedDescription }
                }
            }
            if let window { alert.beginSheetModal(for: window, completionHandler: run) } else { run(alert.runModal()) }
        }
    }

    static func showTeam(app: AppModel, host: HostModel, cwd: String, in window: NSWindow?) {
        guard let parent = window ?? NSApp.keyWindow else { return }
        let sheet = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
        sheet.isReleasedWhenClosed = false
        let end = { [weak parent, weak sheet] in
            guard let sheet else { return }
            parent?.endSheet(sheet)
            sheet.orderOut(nil)
        }
        let panel = TeamPanel(host: host, cwd: cwd, open: { id in
            end()
            app.open(host: host, id: id)
        }, close: end)
        sheet.contentViewController = NSHostingController(rootView: panel)
        parent.beginSheet(sheet)
    }
}

@MainActor
private final class Toggled: NSObject {
    let changed: (Bool) -> Void
    init(_ changed: @escaping (Bool) -> Void) { self.changed = changed }
    @objc func toggle(_ sender: NSButton) { changed(sender.state == .on) }
}
