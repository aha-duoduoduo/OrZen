import AppKit
import OrZenKit
import SwiftUI

struct FolderRequest {
    var host: String
    var start: String?
    var choose: @MainActor (String) -> Void
}

@MainActor
enum FolderChoice {
    static func ask(_ ui: WindowState, host: String, start: String?, then choose: @escaping @MainActor (String) -> Void) {
        guard host == LocalHost.key else { return ui.choosingFolder = FolderRequest(host: host, start: start, choose: choose) }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = String(localized: "选择")
        if let start { panel.directoryURL = URL(fileURLWithPath: start) }
        if panel.runModal() == .OK, let url = panel.url { choose(url.path) }
    }
}

@MainActor
final class FolderPicker: OverlayView {
    private let ui: WindowState
    private let browser: FolderBrowsing
    private let hosting: NSHostingView<FolderBrowser>
    private var keys: Any?
    private static var height: CGFloat { FolderBrowser.barHeight * 2 + FolderBrowser.listHeight + 2 }

    init(ui: WindowState, host: HostModel, request: FolderRequest) {
        self.ui = ui
        browser = FolderBrowsing(host: host, choose: { [ui] path in
            ui.choosingFolder = nil
            request.choose(path)
        })
        hosting = NSHostingView(rootView: FolderBrowser(browser: browser, close: { [ui] in ui.choosingFolder = nil }))
        super.init(width: PaletteView.width)
        box.addSubview(hosting)
        browser.open(request.start)
        keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self, self.window != nil, event.keyCode == 126,
                  event.modifierFlags.intersection(.deviceIndependentFlagsMask).subtracting([.numericPad, .function]) == .command else { return event }
            self.browser.up()
            return nil
        }
    }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil, let keys {
            NSEvent.removeMonitor(keys)
            self.keys = nil
        }
    }

    override func panelHeight(room: CGFloat) -> CGFloat { min(Self.height, max(FolderBrowser.barHeight * 2 + 120, room)) }
    override var tallest: CGFloat { Self.height }
    override func layoutContent() { hosting.frame = box.bounds }
    override func close() { ui.choosingFolder = nil }
}

@MainActor @Observable
final class FolderBrowsing {
    let host: HostModel
    private let choose: (String) -> Void
    var listing: FolderListing?
    var path = ""
    var error: String?

    init(host: HostModel, choose: @escaping (String) -> Void) {
        self.host = host
        self.choose = choose
    }

    @ObservationIgnored private var asking = 0

    func open(_ target: String?) {
        asking += 1
        let asked = asking
        Task {
            do {
                let found = try await host.folders(target)
                guard asked == asking else { return }
                listing = found
                path = found.path
                error = nil
            } catch {
                guard asked == asking else { return }
                self.error = error.localizedDescription
            }
        }
    }

    func up() { if let parent = listing?.parent { open(parent) } }

    func pick() {
        let typed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if let listing, typed.isEmpty || typed == listing.path { return choose(listing.path) }
        asking += 1
        let asked = asking
        Task {
            do {
                let found = try await host.folders(typed)
                if asked == asking { choose(found.path) }
            } catch {
                if asked == asking { self.error = error.localizedDescription }
            }
        }
    }
}

struct FolderBrowser: View {
    static let barHeight: CGFloat = 52
    static var listHeight: CGFloat { 8 * (Theme.row + 2) + 7 * 2 + 16 }
    @Bindable var browser: FolderBrowsing
    var close: () -> Void
    @State private var hovered: String?
    @FocusState private var typing: Bool

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 5) {
                Button { browser.up() } label: {
                    Image(systemName: StepSymbols.parentFolder).font(.system(size: 13, weight: .medium))
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(Color(browser.listing?.parent == nil ? Theme.t3.withAlphaComponent(0.5) : Theme.t2))
                .disabled(browser.listing?.parent == nil)
                .help(String(localized: "上一层（⌘↑）"))
                .accessibilityLabel(String(localized: "上一层"))
                Text(browser.host.name).font(.orzenUI).foregroundStyle(Color(Theme.t3)).lineLimit(1).fixedSize()
                Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold)).foregroundStyle(Color(Theme.t3))
                    .accessibilityHidden(true)
                TextField(String(localized: "输入路径"), text: $browser.path)
                    .textFieldStyle(.plain)
                    .font(.orzenUI)
                    .foregroundStyle(Color(Theme.t1))
                    .focused($typing)
                    .onSubmit(browser.pick)
                    .accessibilityLabel(String(localized: "路径"))
            }
            .padding(.leading, 15)
            .padding(.trailing, 20)
            .frame(height: Self.barHeight)
            line
            folders
            line
            HStack(spacing: 8) {
                if let error = browser.error {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.circle").font(.system(size: 11)).frame(width: 18).accessibilityHidden(true)
                        Text(error).font(.orzenMeta).lineLimit(1)
                    }
                    .foregroundStyle(Color(Theme.fail))
                }
                Spacer(minLength: 8)
                CardButton(title: String(localized: "取消"), style: .soft, action: close)
                CardButton(title: String(localized: "选择"), style: .solid, action: browser.pick)
                    .disabled(browser.listing == nil && browser.path.isEmpty)
            }
            .padding(.horizontal, 20)
            .frame(height: Self.barHeight)
        }
        .onExitCommand(perform: close)
        .task { typing = true }
        .onChange(of: browser.listing?.path) { hovered = nil }
    }

    private var line: some View { Rectangle().fill(Color(Theme.line)).frame(height: 1) }

    private var folders: some View {
        ScrollView {
            LazyVStack(spacing: 2) {
                ForEach(browser.listing?.entries ?? []) { entry in
                    Button { browser.open(entry.path) } label: {
                        HStack(spacing: 10) {
                            Image(systemName: entry.isProject ? "folder.fill" : "folder").font(.system(size: 13))
                                .foregroundStyle(Color(Theme.t3)).frame(width: 18)
                            Text(entry.name).font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                            Spacer(minLength: 8)
                            Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Color(Theme.t3))
                        }
                        .padding(.horizontal, 12)
                        .frame(height: Theme.row + 2)
                        .background(hovered == entry.path ? Color(Theme.sel) : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { inside in hovered = inside ? entry.path : hovered == entry.path ? nil : hovered }
                    .accessibilityLabel(entry.isProject ? String(localized: "\(entry.name)，项目") : entry.name)
                }
            }
            .padding(8)
        }
        .frame(maxHeight: .infinity)
        .overlay {
            if let listing = browser.listing, listing.entries.isEmpty { Text("没有子文件夹").font(.orzenMeta).foregroundStyle(Color(Theme.t3)) }
        }
    }
}
