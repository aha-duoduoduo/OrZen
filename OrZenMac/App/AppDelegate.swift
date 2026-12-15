import AppKit
import OrZenKit
import SwiftUI

/// The app: one main window, the menu bar, and the settings window. AppKit builds the window
/// and its frame; SwiftUI draws a few views inside (the new-conversation page, ⌘K, settings,
/// request cards). Connecting to the Host waits until the first frame is on screen.
@main
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuItemValidation {
    private var app: AppModel!
    private var window: MainWindowController!
    private var notifier: Notifier?
    private var watch: ConnectionWatch?
    private var firstLaunchModel: FirstLaunch?
    private var settings: SettingsWindowController?
    /// What the open settings window shows.
    private weak var settingsModel: SettingsModel?
    private var firstLaunch: FirstLaunchWindowController?

    static func main() {
        let application = NSApplication.shared
        // The chosen appearance before launching finishes: set later, the system still draws what
        // it draws for the app (the full-screen title bar) in the system's own appearance.
        application.appearance = AppearanceMode.saved.appearance
        let delegate = AppDelegate()
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }

    /// An invitation link opened on this Mac (sent by AirDrop or Messages): the first start takes it
    /// while it asks; otherwise this Mac joins that owner's devices, its own key made one with theirs.
    func application(_ application: NSApplication, open urls: [URL]) {
        guard let link = urls.first, let invitation = Invitation.parse(link.absoluteString, scheme: Identity.urlScheme) else { return }
        if firstLaunchModel?.open(link) == true { return }
        Task { [app] in
            guard let app else { return }
            let alert = NSAlert()
            do {
                let name = try await Invite.join(invitation, into: app)
                alert.messageText = String(localized: "已加入")
                alert.informativeText = String(localized: "已通过“\(name)”加入，你的主机会陆续出现在列表中。")
            } catch {
                alert.messageText = String(localized: "没能加入")
                alert.informativeText = error.localizedDescription
            }
            alert.runModal()
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        #if ORZEN_TEST_HOOKS
        // `-OrZenUninstallHost YES`: takes the Host the app installed off this Mac, then quits.
        if UserDefaults.standard.bool(forKey: "OrZenUninstallHost") {
            Task { await HostInstall.uninstall(); NSApp.terminate(nil) }
            return
        }
        #endif
        app = AppModel(own: HostModel(id: LocalHost.key, name: String(localized: "这台 Mac"), routes: [LocalHost.url], token: { LocalHost.token() }))
        window = MainWindowController(app: app)
        // A Mac that had OrZen before the first start asked about the owner makes the owner's key,
        // as it did then; a new one asks in the first start (docs/connection.md).
        if !FirstLaunch.isDue { _ = Owner.makeKey(); Owner.certifyHere() }
        watchKeys()
        app.finishLoading()
        // A Mac not set up yet starts with the first start's window; the main window opens after it.
        if FirstLaunch.isDue {
            let model = FirstLaunch(app: app) { [weak self] in self?.notifier?.startAsking() }
            firstLaunchModel = model
            firstLaunch = FirstLaunchWindowController(model: model) { [weak self] in
                self?.firstLaunch?.close()
                self?.firstLaunch = nil
                self?.firstLaunchModel = nil
                self?.window.showWindow(nil)
            }
            firstLaunch?.showWindow(nil)
        } else {
            window.showWindow(nil)
        }
        // Before launching finishes: a notification that launched the app is handed to the
        // delegate there is by then, and none was set yet after the first frame.
        notifier = Notifier(app: app, asks: firstLaunch == nil) { [weak self] in self?.window.showWindow(nil) }
        NotificationCenter.default.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.app.markRead() }
        }
        DispatchQueue.main.async { [self] in
            Perf.firstFrame()
            // After the first frame: with the menu bar, AppKit adds 听写 and 表情与符号 to the
            // 编辑 menu and loads the text input frameworks for them, some 10 to 25 ms.
            AfterFrame.run {
                Updates.shared.start()
                NSApp.mainMenu = MainMenu.make()
            }
            #if ORZEN_TEST_HOOKS
            startMotionProbe()
            ScaleProbe.startIfRequested(app)
            CardsCheck.startIfRequested(app: app, cards: window.cards)
            // `-OrZenOpen settings`, `cards` or `sidebar` (closes the sidebar): opens it after launch, for pictures taken where
            // no keyboard or pointer can reach the app (a virtual Mac on another system).
            switch UserDefaults.standard.string(forKey: "OrZenOpen") {
            case "settings": DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.showSettings(nil) }
            case "cards": DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.window.toggleCards(nil) }
            case "sidebar": DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.window.toggleSidebarColumn(nil) }
            default: break
            }
            #endif
            app.start()
            // A Mac without a Host gets the one the app carries (the first launch waits for it), and
            // one the app installed follows it to its version once the app is updated.
            Task { [app] in
                guard (try? await HostInstall.ensure()) != nil, let own = app?.host(LocalHost.key) else { return }
                await HostInstall.follow(own)
            }
            Task.detached(priority: .utility) { await UCUInstall.replaceOld() }
            watch = ConnectionWatch(app: app)
            // Copies of other machines' files a preview left at the last quit.
            DispatchQueue.global(qos: .utility).async { PreviewLoader.clearCopies() }
            ImageStore.tidy()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag, firstLaunch == nil { window.showWindow(nil) }
        return true
    }

    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    // MARK: Menu and toolbar actions

    @objc func newConversation(_ sender: Any?) {
        window.showWindow(nil)
        app.newConversation()
    }

    @objc func openPalette(_ sender: Any?) {
        window.showWindow(nil)
        window.ui.paletteOpen = true
    }

    @objc func allowRequest(_ sender: Any?) { app.allowPendingRequest() }
    @objc func stop(_ sender: Any?) { app.interrupt() }

    @objc func renameConversation(_ sender: Any?) { window.ui.rename(app.selection, in: app) }

    @objc func findInConversation(_ sender: Any?) { window.find(nil) }
    @objc func addFiles(_ sender: Any?) { window.addFiles() }
    @objc func findNext(_ sender: Any?) { window.find(1) }
    @objc func findPrevious(_ sender: Any?) { window.find(-1) }

    @objc func togglePin(_ sender: Any?) {
        if let current = app.current { ConversationMenu.togglePin(host: current.host, id: current.id) }
    }

    @objc func toggleArchive(_ sender: Any?) {
        if let current = app.current { ConversationMenu.toggleArchive(host: current.host, id: current.id) }
    }

    @objc func deleteConversation(_ sender: Any?) {
        if let current = app.current { ConversationMenu.confirmDelete(app: app, host: current.host, id: current.id, in: window.window) }
    }

    /// From a subagent to the conversation that handed it the work; from a branch to the one it came from.
    @objc func openForkOrigin(_ sender: Any?) {
        guard let current = app.current, let conversation = current.conversation,
              let origin = conversation.parentId ?? conversation.forkedFrom?.conversationId else { return }
        app.selection = .conversation(host: current.host.id, id: origin)
    }

    @objc func openFolder(_ sender: Any?) {
        guard let folder = OpenWith.folder(app), let target = OpenWith.preferred else { return }
        OpenWith.open(folder, with: target)
    }

    @objc func nextConversation(_ sender: Any?) { app.selectConversation(offset: 1) }
    @objc func previousConversation(_ sender: Any?) { app.selectConversation(offset: -1) }
    @objc func zoomIn(_ sender: Any?) {
        FontScale.shared.zoomIn()
        window.showZoomHUD()
    }
    @objc func zoomOut(_ sender: Any?) {
        FontScale.shared.zoomOut()
        window.showZoomHUD()
    }
    @objc func resetZoom(_ sender: Any?) {
        FontScale.shared.reset()
        window.showZoomHUD()
    }

    /// ⌃⇥ and ⌃⇧⇥ move between conversations, ⌘1 to ⌘9 jump to the sidebar's first nine, and
    /// ⌘+ / ⌘= / ⌘- / ⌘0 scale the text: taken before the text views, which would use Tab or
    /// swallow ⌘= on layouts where + needs Shift.
    private func watchKeys() {
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting([.numericPad, .function, .capsLock])
            if flags.contains(.command), flags.isSubset(of: [.command, .shift]), let step = Self.zoomStep(event.charactersIgnoringModifiers, shift: flags.contains(.shift)) {
                switch step {
                case .in: self.zoomIn(nil)
                case .out: self.zoomOut(nil)
                case .reset: self.resetZoom(nil)
                }
                return nil
            }
            guard event.window === self.window.window else { return event }
            if event.keyCode == 48, flags == .control || flags == [.control, .shift] {
                self.app.selectConversation(offset: flags.contains(.shift) ? -1 : 1)
                return nil
            }
            if flags == .command, let digit = event.charactersIgnoringModifiers.flatMap(Int.init), (1...9).contains(digit) {
                self.app.selectConversation(number: digit)
                return nil
            }
            return event
        }
    }

    private enum ZoomStep { case `in`, out, reset }

    /// What the key typed with ⌘ asks for, by its character: where + or 0 is differs by keyboard.
    /// ⌘= is ⌘+ without Shift where + needs it; with Shift, = is another key's on some layouts.
    private static func zoomStep(_ key: String?, shift: Bool) -> ZoomStep? {
        switch key {
        case "+": .in
        case "=" where !shift: .in
        case "-" where !shift: .out
        case "0": .reset
        default: nil
        }
    }

    /// The 对话 menu acts on the open conversation, and names what it would do to it.
    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        let conversation = app.current?.conversation
        switch item.action {
        case #selector(renameConversation(_:)), #selector(findInConversation(_:)), #selector(findNext(_:)), #selector(findPrevious(_:)):
            return app.current != nil
        case #selector(togglePin(_:)):
            item.title = conversation?.pinnedAt == nil ? String(localized: "置顶") : String(localized: "取消置顶")
            return conversation != nil && conversation?.archivedAt == nil
        case #selector(toggleArchive(_:)):
            item.title = conversation?.archivedAt == nil ? String(localized: "归档") : String(localized: "取消归档")
            return conversation != nil
        case #selector(deleteConversation(_:)): return conversation?.status == .idle
        case #selector(allowRequest(_:)):
            guard let current = app.current, let request = current.host.open(current.id).pendingRequest else { return false }
            return request.data["request"]?.string != "question"
        case #selector(openFolder(_:)):
            let target = OpenWith.folder(app) == nil ? nil : OpenWith.preferred
            item.title = target.map { String(localized: "用 \($0.name) 打开") } ?? String(localized: "打开文件夹")
            return target != nil
        case #selector(openForkOrigin(_:)):
            item.title = conversation?.parentId != nil ? String(localized: "打开上层对话") : String(localized: "打开原对话")
            item.isHidden = conversation?.parentId == nil && conversation?.forkedFrom == nil
            return !item.isHidden
        case #selector(zoomIn(_:)): return FontScale.shared.canZoomIn
        case #selector(zoomOut(_:)): return FontScale.shared.canZoomOut
        case #selector(resetZoom(_:)): return !FontScale.shared.isDefault
        default: return true
        }
    }

    /// The settings window over the main window, read from the Host afresh each time it opens.
    @objc func showSettings(_ sender: Any?) {
        showSettings(at: nil)
    }

    /// Settings at 设备与连接, where updates are put in place (`Updates`).
    @objc func showUpdates(_ sender: Any?) {
        showSettings(at: .machine)
    }

    /// 检查更新…: the answer shows at 设备与连接.
    @objc func checkForUpdates(_ sender: Any?) {
        showSettings(at: .machine)
        Updates.shared.check()
    }

    private func showSettings(at section: SettingsModel.Section?) {
        window.showWindow(nil)
        guard let parent = window.window else { return }
        let settings = self.settings ?? SettingsWindowController()
        self.settings = settings
        if let section, settings.window?.isVisible == true { settingsModel?.section = section }
        settings.show(over: parent) {
            let model = SettingsModel(app: app)
            if let section { model.section = section }
            settingsModel = model
            return SettingsController(rootView: SettingsView(model: model))
        }
    }

    // MARK: Measuring

    #if ORZEN_TEST_HOOKS
    /// Switches among the eight latest conversations, then puts the selection and groups back.
    /// `-OrZenMotionHost <id>` keeps to one machine's: seeing a conversation reads it there.
    private func startMotionProbe() {
        let saved = (app.selection, app.groupChoices)
        let arguments = ProcessInfo.processInfo.arguments
        let only = arguments.firstIndex(of: "-OrZenMotionHost").flatMap { $0 + 1 < arguments.count ? arguments[$0 + 1] : nil }
        MotionProbe.cards = ({ [window] in window?.toggleCards(nil) }, { [window] in window?.textPlace ?? 0 })
        MotionProbe.startIfRequested { [app, ui = window.ui] in
            guard let app else { return [] }
            let latest = app.hosts.filter { only == nil || $0.id == only }
                .flatMap { host in host.conversations.values.filter { $0.parentId == nil }.map { (host.id, $0) } }
                .sorted { $0.1.activityAt > $1.1.activityAt }
                .prefix(8)
            return latest.map { host, conversation in
                let selection = Selection.conversation(host: host, id: conversation.id)
                return (hover: { ui.hovered = selection }, select: { app.selection = selection })
            }
        } finish: { [app] in
            app?.selection = saved.0
            app?.groupChoices = saved.1
        }
    }
    #endif
}
