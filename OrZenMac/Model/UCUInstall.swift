import AppKit
import OrZenKit

/// UCU, which the Mac's first start offers to install, as UCU's release notes say: UCU.zip holding the signed, notarized UCU.app, from the address the identity
/// names (`Identity.ucuDownload`), checked the way UCU checks its own updates, unpacked
/// keeping its signature into Applications, or the user's own Applications when that one cannot be
/// written. Known and opened by its bundle id, never by its name. Its permissions it asks for itself,
/// in its own window, when it first opens. UCU before 0.2.0 does not update itself: each start of
/// OrZen replaces such a one with the latest, once; from then on UCU does it.
enum UCUInstall {
    static let bundleID = "com.infinite-explorations.UCU"
    private static let teamID = "29596WB83U"
    private static let selfUpdating = "0.2.0"

    /// Where the system has it, if it has it.
    static var installed: URL? { NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) }

    /// Downloads and puts it in place; where it went, nil when it did not. Without an address
    /// nothing is downloaded.
    static func install() async -> URL? {
        guard let zip = await download() else { return nil }
        defer { try? FileManager.default.removeItem(at: zip) }
        var folders = [URL(fileURLWithPath: "/Applications"), FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications")]
        #if ORZEN_TEST_HOOKS
        // `-OrZenUCUFolder <path>`: put there instead, so a test never replaces the UCU in use.
        if let folder = UserDefaults.standard.string(forKey: "OrZenUCUFolder") { folders = [URL(fileURLWithPath: folder)] }
        #endif
        do {
            let placed = try await Task.detached { try place(zip: zip, in: folders) }.value
            Perf.log.info("ucu installed at \(placed.path, privacy: .public)")
            return placed
        } catch {
            Perf.log.error("ucu install failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    /// At each start: a UCU older than 0.2.0 is replaced by the latest. Nothing is shown; a
    /// failure is logged and the old one stays as it was, so the next start tries again.
    static func replaceOld() async {
        var old = installed
        #if ORZEN_TEST_HOOKS
        // `-OrZenUCUApp <path>`: the UCU to look at, so a test never touches the one in use.
        if let path = UserDefaults.standard.string(forKey: "OrZenUCUApp") { old = URL(fileURLWithPath: path) }
        #endif
        guard let app = old, let have = plistValue(app, "CFBundleShortVersionString"),
              compare(have, selfUpdating) < 0, let zip = await download() else { return }
        defer { try? FileManager.default.removeItem(at: zip) }
        Perf.log.info("ucu \(have, privacy: .public) is replaced by the latest")
        // Kept in the menu bar it is reopened so; one an agent only started is not, the system starts it at
        // the next call (a failed check counts as not kept).
        let wasOpen = isRunning(app) && staysInMenuBar(app)
        do {
            let version = try await Task.detached { try replace(app, with: zip, newerThan: have) }.value
            Perf.log.info("ucu is now \(version, privacy: .public)")
            if wasOpen { open(placed: app, resident: true) }
        } catch {
            Perf.log.error("ucu replace failed: \(error.localizedDescription, privacy: .public)")
            // Stopped for the exchange that did not happen: the old one goes on.
            if !isRunning(app), wasOpen { open(placed: app, resident: true) }
        }
    }

    /// Opens it, by its bundle id; just installed, the system may not know it by that yet.
    static func open(placed: URL?, resident: Bool = false) {
        guard let app = (resident ? placed : nil) ?? installed ?? placed else { return }
        let configuration = NSWorkspace.OpenConfiguration()
        if resident {
            // As the system starts it for a UCU kept in the menu bar, by path: a second UCU.app
            // with the same id (a test's) would be found by id as well.
            configuration.arguments = ["daemon"]
            configuration.environment = ["UCU_RESIDENT": "1"].merging(testEnvironment) { $1 }
            configuration.createsNewApplicationInstance = true
            configuration.activates = false
        }
        NSWorkspace.shared.openApplication(at: app, configuration: configuration)
    }

    struct Failure: LocalizedError {
        let errorDescription: String?
    }

    private static func download() async -> URL? {
        var source = Identity.ucuDownload
        #if ORZEN_TEST_HOOKS
        if let address = UserDefaults.standard.string(forKey: "OrZenUCUDownload") { source = URL(string: address) }
        #endif
        guard let source else {
            Perf.log.info("ucu download skipped: no download address")
            return nil
        }
        do {
            return try await URLSession.shared.download(from: source).0
        } catch {
            Perf.log.error("ucu download failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    /// Unpacks `zip` beside where UCU.app goes (a swap needs the same volume), checks it, and puts
    /// it in the first of `folders` that can be written, replacing the one there; where it went.
    nonisolated static func place(zip: URL, in folders: [URL]) throws -> URL {
        let files = FileManager.default
        for folder in folders {
            try? files.createDirectory(at: folder, withIntermediateDirectories: true)
            guard files.isWritableFile(atPath: folder.path) else { continue }
            let target = folder.appendingPathComponent("UCU.app")
            let staging = folder.appendingPathComponent(".UCU-update-\(UUID().uuidString)")
            defer { try? files.removeItem(at: staging) }
            let new = try unpack(zip, into: staging)
            if files.fileExists(atPath: target.path) {
                try swap(new, target)
            } else {
                try files.moveItem(at: new, to: target)
            }
            return target
        }
        throw Failure(errorDescription: "no Applications folder UCU can be put in")
    }

    /// Puts the UCU in `zip` in place of `app`, as UCU does its own update: checked beside it, its
    /// background service stopped, the two exchanged in one step. Any step failing leaves `app` as
    /// it was. The new version.
    nonisolated private static func replace(_ app: URL, with zip: URL, newerThan have: String) throws -> String {
        let files = FileManager.default
        let staging = app.deletingLastPathComponent().appendingPathComponent(".UCU-update-\(UUID().uuidString)")
        defer { try? files.removeItem(at: staging) }
        guard files.isWritableFile(atPath: staging.deletingLastPathComponent().path) else {
            throw Failure(errorDescription: "\(app.deletingLastPathComponent().path) cannot be written")
        }
        let new = try unpack(zip, into: staging)
        guard let version = plistValue(new, "CFBundleShortVersionString"), compare(version, have) > 0, compare(version, selfUpdating) >= 0 else {
            throw Failure(errorDescription: "the download is not a newer UCU that updates itself")
        }
        // 0.1.0 has `stop` as well: it returns once the background service has ended.
        let stop = Process()
        stop.executableURL = app.appendingPathComponent("Contents/MacOS/ucu")
        stop.arguments = ["stop"]
        stop.environment = ProcessInfo.processInfo.environment.merging(testEnvironment) { $1 }
        try stop.run()
        stop.waitUntilExit()
        try swap(new, app)
        return version
    }

    /// The zip's UCU.app, unpacked keeping its signature into `folder`, and only if it is UCU,
    /// signed by UCU's team and notarized.
    nonisolated private static func unpack(_ zip: URL, into folder: URL) throws -> URL {
        let (status, output) = run("/usr/bin/ditto", ["-x", "-k", zip.path, folder.path])
        let app = folder.appendingPathComponent("UCU.app")
        guard status == 0, plistValue(app, "CFBundleIdentifier") == bundleID else {
            throw Failure(errorDescription: "UCU.zip holds no UCU.app: \(output)")
        }
        let signed = "anchor apple generic and identifier \"\(bundleID)\" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"\(teamID)\""
        for (requirement, what) in [(signed, "signed with the Developer ID of team \(teamID)"), ("notarized", "notarized")] {
            let (status, output) = run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R=" + requirement, app.path])
            guard status == 0 else { throw Failure(errorDescription: "UCU.app is not \(what): \(output)") }
        }
        return app
    }

    /// Exchanges two paths in one step, so `b` is always a whole app: the old one if this fails.
    nonisolated private static func swap(_ a: URL, _ b: URL) throws {
        guard renamex_np(a.path, b.path, UInt32(RENAME_SWAP)) == 0 else {
            throw Failure(errorDescription: "exchanging \(b.path): \(String(cString: strerror(errno)))")
        }
    }

    nonisolated private static func run(_ tool: String, _ arguments: [String]) -> (Int32, String) {
        let process = Process()
        let pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: tool)
        process.arguments = arguments
        process.standardOutput = pipe
        process.standardError = pipe
        guard (try? process.run()) != nil else { return (-1, "\(tool) did not start") }
        let output = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return (process.terminationStatus, String(decoding: output, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines))
    }

    /// An app's Info.plist value, read from the file each time: `Bundle` keeps what it read of a
    /// path, and one app put where another was would still be taken for it.
    nonisolated private static func plistValue(_ app: URL, _ key: String) -> String? {
        guard let data = try? Data(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else { return nil }
        return plist[key] as? String
    }

    /// Dotted version numbers compared by number: -1, 0 or 1.
    nonisolated static func compare(_ a: String, _ b: String) -> Int {
        let x = a.split(separator: ".").map { Int($0) ?? 0 }, y = b.split(separator: ".").map { Int($0) ?? 0 }
        for i in 0..<max(x.count, y.count) {
            let l = i < x.count ? x[i] : 0, r = i < y.count ? y[i] : 0
            if l != r { return l < r ? -1 : 1 }
        }
        return 0
    }

    /// The running UCU's own check says whether it stays in the menu bar: it asks the running
    /// background service and starts none (0.1.0 has the line already).
    nonisolated private static func staysInMenuBar(_ app: URL) -> Bool {
        let process = Process(), pipe = Pipe()
        process.executableURL = app.appendingPathComponent("Contents/MacOS/ucu")
        process.arguments = ["doctor"]
        process.environment = ProcessInfo.processInfo.environment.merging(testEnvironment) { $1 }
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return false }
        let output = String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        process.waitUntilExit()
        return output.contains("Stays in the menu bar: yes")
    }

    /// Whether this very UCU.app is running: by path, since a test's UCU has the same id.
    private static func isRunning(_ app: URL) -> Bool {
        NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).contains {
            $0.bundleURL?.resolvingSymlinksInPath() == app.resolvingSymlinksInPath()
        }
    }

    /// `-OrZenUCUHome <folder>`: the data folder of a test's UCU (`UCU_HOME`), so stopping and
    /// reopening it leaves the UCU in use alone.
    private static var testEnvironment: [String: String] {
        #if ORZEN_TEST_HOOKS
        if let home = UserDefaults.standard.string(forKey: "OrZenUCUHome") { return ["UCU_HOME": home] }
        #endif
        return [:]
    }
}
