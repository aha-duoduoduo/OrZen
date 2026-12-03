import AppKit

/// The menu bar. Items without a target go up the responder chain: text views take the edit
/// commands, the split view the sidebar, the app delegate the rest. AppKit adds its own items
/// (window tiling, dictation, emoji, help search) to the menus registered with `NSApp`.
@MainActor
enum MainMenu {
    /// 检查更新…, for a build that updates itself (`Updates`): answered at 设置 › 设备与连接.
    private static func updatesItem() -> NSMenuItem {
        item(String(localized: "检查更新…"), #selector(AppDelegate.checkForUpdates(_:)))
    }

    static func make() -> NSMenu {
        let bar = NSMenu()

        let services = NSMenu(title: String(localized: "服务"))
        NSApp.servicesMenu = services
        bar.addItem(menu("OrZen", [
            item(String(localized: "关于 OrZen"), #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
        ] + (Updates.shared.available ? [updatesItem()] : []) + [
            .separator(),
            item(String(localized: "设置…"), #selector(AppDelegate.showSettings(_:)), ","),
            .separator(),
            submenu(String(localized: "服务"), services),
            .separator(),
            item(String(localized: "隐藏 OrZen"), #selector(NSApplication.hide(_:)), "h"),
            item(String(localized: "隐藏其他"), #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            item(String(localized: "全部显示"), #selector(NSApplication.unhideAllApplications(_:))),
            .separator(),
            item(String(localized: "退出 OrZen"), #selector(NSApplication.terminate(_:)), "q"),
        ]))

        // Its own key: elsewhere 文件 is “Files”, the menu is “File”.
        bar.addItem(menu(String(localized: "menu.file", defaultValue: "文件"), [
            item(String(localized: "新对话"), #selector(AppDelegate.newConversation(_:)), "n"),
            item(String(localized: "搜索并切换…"), #selector(AppDelegate.openPalette(_:)), "k"),
            .separator(),
            item(String(localized: "关闭窗口"), #selector(NSWindow.performClose(_:)), "w"),
        ]))

        bar.addItem(menu(String(localized: "编辑"), [
            item(String(localized: "撤销"), Selector(("undo:")), "z"),
            item(String(localized: "重做"), Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            item(String(localized: "剪切"), #selector(NSText.cut(_:)), "x"),
            item(String(localized: "拷贝"), #selector(NSText.copy(_:)), "c"),
            item(String(localized: "粘贴"), #selector(NSText.paste(_:)), "v"),
            item(String(localized: "删除"), #selector(NSText.delete(_:))),
            item(String(localized: "全选"), #selector(NSText.selectAll(_:)), "a"),
            .separator(),
            item(String(localized: "查找…"), #selector(AppDelegate.findInConversation(_:)), "f"),
            item(String(localized: "查找下一个"), #selector(AppDelegate.findNext(_:)), "g"),
            item(String(localized: "查找上一个"), #selector(AppDelegate.findPrevious(_:)), "g", [.command, .shift]),
        ]))

        bar.addItem(menu(String(localized: "显示"), [
            item(String(localized: "显示侧栏"), #selector(MainWindowController.toggleSidebarColumn(_:)), "s", [.command, .control]),
            item(String(localized: "显示卡片"), #selector(MainWindowController.toggleCards(_:)), "i", [.command, .option]),
            item(String(localized: "下一张卡片"), #selector(MainWindowController.nextCard(_:)), String(UnicodeScalar(NSRightArrowFunctionKey)!), [.command, .option]),
            item(String(localized: "上一张卡片"), #selector(MainWindowController.previousCard(_:)), String(UnicodeScalar(NSLeftArrowFunctionKey)!), [.command, .option]),
            item(String(localized: "平铺卡片"), #selector(MainWindowController.toggleTiles(_:))),
            item(String(localized: "新的旁问"), #selector(MainWindowController.newAside(_:))),
            .separator(),
            item(String(localized: "放大"), #selector(AppDelegate.zoomIn(_:)), "+"),
            item(String(localized: "缩小"), #selector(AppDelegate.zoomOut(_:)), "-"),
            item(String(localized: "实际大小"), #selector(AppDelegate.resetZoom(_:)), "0"),
            .separator(),
            item(String(localized: "进入全屏幕"), #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
        ]))

        bar.addItem(menu(String(localized: "menu.conversation", defaultValue: "对话"), [
            item(String(localized: "允许当前请求"), #selector(AppDelegate.allowRequest(_:)), "\r"),
            item(String(localized: "停止"), #selector(AppDelegate.stop(_:)), "."),
            item(String(localized: "添加文件…"), #selector(AppDelegate.addFiles(_:)), "a", [.command, .shift]),
            .separator(),
            item(String(localized: "重命名"), #selector(AppDelegate.renameConversation(_:))),
            item(String(localized: "置顶"), #selector(AppDelegate.togglePin(_:))),
            item(String(localized: "归档"), #selector(AppDelegate.toggleArchive(_:))),
            item(String(localized: "删除…"), #selector(AppDelegate.deleteConversation(_:))),
            item(String(localized: "打开原对话"), #selector(AppDelegate.openForkOrigin(_:))),
            item(String(localized: "打开文件夹"), #selector(AppDelegate.openFolder(_:)), "o"),
            .separator(),
            item(String(localized: "下一个对话"), #selector(AppDelegate.nextConversation(_:)), "\t", [.control]),
            item(String(localized: "上一个对话"), #selector(AppDelegate.previousConversation(_:)), "\t", [.control, .shift]),
        ]))

        let window = menu(String(localized: "窗口"), [
            item(String(localized: "最小化"), #selector(NSWindow.performMiniaturize(_:)), "m"),
            item(String(localized: "缩放"), #selector(NSWindow.performZoom(_:))),
            .separator(),
            item(String(localized: "前置全部窗口"), #selector(NSApplication.arrangeInFront(_:))),
        ])
        NSApp.windowsMenu = window.submenu
        bar.addItem(window)

        let help = menu(String(localized: "帮助"), [])
        NSApp.helpMenu = help.submenu
        bar.addItem(help)
        return bar
    }

    private static func menu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
        let menu = NSMenu(title: title)
        for item in items { menu.addItem(item) }
        return submenu(title, menu)
    }

    private static func submenu(_ title: String, _ menu: NSMenu) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        item.submenu = menu
        return item
    }

    private static func item(_ title: String, _ action: Selector, _ key: String = "",
                             _ modifiers: NSEvent.ModifierFlags = .command) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        if !key.isEmpty { item.keyEquivalentModifierMask = modifiers }
        return item
    }
}
