import AppKit

/// The apps a conversation's folder opens in: the editors and terminals installed on this Mac,
/// and Finder. The one chosen in settings opens it with ⌘O, and the files answers link to.
@MainActor
enum OpenWith {
    struct Target: Equatable {
        let id: String
        let name: String
        let url: URL
        var icon: NSImage { NSWorkspace.shared.icon(forFile: url.path) }
    }

    /// Editors, then terminals, then Finder.
    private static let known = [
        "com.todesktop.230313mzl4w4u92", "com.microsoft.VSCode", "dev.zed.Zed", "com.exafunction.windsurf", "com.apple.dt.Xcode",
        "com.sublimetext.4", "com.panic.Nova", "com.jetbrains.intellij", "com.jetbrains.WebStorm", "com.jetbrains.pycharm",
        "com.mitchellh.ghostty", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.apple.Terminal", "com.apple.finder"
    ]
    private static let key = "orzen.openWith"

    static var installed: [Target] {
        known.compactMap { id in
            guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: id) else { return nil }
            let name = FileManager.default.displayName(atPath: url.path).replacingOccurrences(of: ".app", with: "")
            return Target(id: id, name: name, url: url)
        }
    }

    /// The one chosen, else the first editor found.
    static var preferred: Target? {
        let all = installed
        return all.first { $0.id == UserDefaults.standard.string(forKey: key) } ?? all.first
    }

    static func choose(_ target: Target) {
        UserDefaults.standard.set(target.id, forKey: key)
    }

    /// The open conversation's folder, when it is on this Mac.
    static func folder(_ app: AppModel) -> String? {
        guard let current = app.current, current.host.id == LocalHost.key, let cwd = current.conversation?.cwd, !cwd.isEmpty,
              FileManager.default.fileExists(atPath: cwd) else { return nil }
        return cwd
    }

    static func open(_ folder: String, with target: Target) {
        if target.id == "com.apple.finder" {
            NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: folder)
        } else {
            NSWorkspace.shared.open([URL(fileURLWithPath: folder, isDirectory: true)], withApplicationAt: target.url,
                                    configuration: NSWorkspace.OpenConfiguration())
        }
    }

    /// An address rather than a file: `name.ts:12` reads as a scheme too, so only a known one, or
    /// one followed by //, is.
    static func isAddress(_ link: String) -> Bool {
        guard let scheme = URL(string: link)?.scheme?.lowercased(), scheme != "file" else { return false }
        return ["http", "https", "mailto"].contains(scheme) || link.lowercased().hasPrefix(scheme + "://")
    }

    /// A link in an answer: a web address in the browser; a file on this Mac (from the
    /// conversation's folder, `path:12` or `path#L12` for a line) in the editor the folder opens
    /// in, at the line when the editor takes one.
    static func openLink(_ link: String, app: AppModel) {
        if isAddress(link), let url = URL(string: link) {
            NSWorkspace.shared.open(url)
            return
        }
        var (path, line) = FileLink.place(of: link)
        guard let current = app.current, current.host.id == LocalHost.key else { return }
        if path.hasPrefix("~/") { path = NSHomeDirectory() + path.dropFirst(1) }
        if !path.hasPrefix("/") {
            guard let cwd = current.conversation?.cwd else { return }
            path = (cwd as NSString).appendingPathComponent(path)
        }
        guard FileManager.default.fileExists(atPath: path) else { return }
        openFile(path, line: line)
    }

    private static let terminals: Set = ["com.mitchellh.ghostty", "com.googlecode.iterm2", "dev.warp.Warp-Stable", "com.apple.Terminal", "com.apple.finder"]
    /// Editors that open a file at a line through an address of their own.
    private static let lineSchemes = ["com.microsoft.VSCode": "vscode", "com.todesktop.230313mzl4w4u92": "cursor", "com.exafunction.windsurf": "windsurf"]

    static func openFile(_ path: String, line: Int?) {
        guard let target = preferred, !terminals.contains(target.id) else {
            NSWorkspace.shared.open(URL(fileURLWithPath: path))
            return
        }
        if let line, let scheme = lineSchemes[target.id],
           let url = URL(string: "\(scheme)://file\(path.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? path):\(line)") {
            NSWorkspace.shared.open(url)
            return
        }
        NSWorkspace.shared.open([URL(fileURLWithPath: path)], withApplicationAt: target.url, configuration: NSWorkspace.OpenConfiguration())
    }
}
