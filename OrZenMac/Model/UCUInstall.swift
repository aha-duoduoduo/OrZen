import AppKit
import OrZenKit

/// UCU, which the Mac's first start offers to install, as UCU's release notes say: UCU.zip holding the signed, notarized UCU.app, from the address the identity
/// names (`Identity.ucuDownload`), unpacked keeping its signature into Applications, or the user's
/// own Applications when that one cannot be written; a UCU.app already there is replaced, so the
/// same steps update it. Known and opened by its bundle id, never by its name. Its permissions it
/// asks for itself, in its own window, when it first opens.
enum UCUInstall {
    static let bundleID = "com.infinite-explorations.UCU"

    /// Where the system has it, if it has it.
    static var installed: URL? { NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) }

    /// Downloads and puts it in place; where it went, nil when it did not. Without an address
    /// nothing is downloaded.
    static func install() async -> URL? {
        guard let source = Identity.ucuDownload else {
            Perf.log.info("ucu install skipped: no download address")
            return nil
        }
        do {
            let (zip, _) = try await URLSession.shared.download(from: source)
            defer { try? FileManager.default.removeItem(at: zip) }
            var folders = [URL(fileURLWithPath: "/Applications"), FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications")]
            #if ORZEN_TEST_HOOKS
            // `-OrZenUCUFolder <path>`: put there instead, so a test never replaces the UCU in use.
            if let folder = UserDefaults.standard.string(forKey: "OrZenUCUFolder") { folders = [URL(fileURLWithPath: folder)] }
            #endif
            let placed = try await Task.detached { try place(zip: zip, in: folders, bundleID: bundleID) }.value
            Perf.log.info("ucu installed at \(placed.path, privacy: .public)")
            return placed
        } catch {
            Perf.log.error("ucu install failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    /// UCU's MCP server added to each agent the Host has whose own configuration can be written
    /// (`harness-config`), as UCU's own 连接 adds it: named `ucu`, its program run with `mcp`; one
    /// that has a `ucu` already keeps it. Pi's timeout outlasts a step UCU hands to the user, as
    /// UCU sets it.
    static func connect(_ app: URL, on host: HostModel) async {
        guard let list: HarnessConfigList = try? await host.request("harness-config.list") else { return }
        let command = app.appendingPathComponent("Contents/MacOS/ucu").path
        for agent in list.agents where !list.items.contains(where: { $0.kind == "mcp" && $0.agent == agent.id && $0.name == "ucu" }) {
            var server: [String: JSONValue] = ["command": .string(command), "args": .array([.string("mcp")])]
            if agent.id == "pi" { server["toolTimeoutSeconds"] = .number(660) }
            do {
                let _: JSONValue = try await host.request("harness-config.write", ["kind": .string("mcp"), "agent": .string(agent.id), "name": .string("ucu"), "value": .object(server)])
                Perf.log.info("ucu added to \(agent.id, privacy: .public)")
            } catch {
                Perf.log.error("ucu not added to \(agent.id, privacy: .public): \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    /// Opens it, by its bundle id; just installed, the system may not know it by that yet.
    static func open(placed: URL?) {
        guard let app = installed ?? placed else { return }
        NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration())
    }

    struct Failure: LocalizedError {
        let errorDescription: String?
    }

    /// Unpacks `zip` and puts its UCU.app in the first of `folders` that can be written, replacing
    /// the one there; where it went.
    nonisolated static func place(zip: URL, in folders: [URL], bundleID: String) throws -> URL {
        let files = FileManager.default
        let unpacked = files.temporaryDirectory.appendingPathComponent("ucu-\(UUID().uuidString)")
        defer { try? files.removeItem(at: unpacked) }
        let ditto = Process()
        ditto.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        ditto.arguments = ["-x", "-k", zip.path, unpacked.path]
        try ditto.run()
        ditto.waitUntilExit()
        let app = unpacked.appendingPathComponent("UCU.app")
        guard ditto.terminationStatus == 0, identifier(of: app) == bundleID else {
            throw Failure(errorDescription: String(localized: "UCU.zip 里没有 UCU.app"))
        }
        for folder in folders {
            try? files.createDirectory(at: folder, withIntermediateDirectories: true)
            guard files.isWritableFile(atPath: folder.path) else { continue }
            let target = folder.appendingPathComponent("UCU.app")
            if files.fileExists(atPath: target.path) {
                _ = try files.replaceItemAt(target, withItemAt: app)
            } else {
                try files.moveItem(at: app, to: target)
            }
            return target
        }
        throw Failure(errorDescription: String(localized: "没有能放 UCU 的应用程序文件夹"))
    }

    /// An app's bundle id read from its Info.plist each time: `Bundle` keeps what it read of a path,
    /// and one app put where another was would still be taken for it.
    nonisolated private static func identifier(of app: URL) -> String? {
        guard let data = try? Data(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return nil }
        return plist["CFBundleIdentifier"] as? String
    }
}
