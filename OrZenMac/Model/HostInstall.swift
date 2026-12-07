import Foundation
import ServiceManagement

/// Makes sure this Mac has its Host running: the first launch calls it as its animation starts and
/// goes on once it returns; "重试" calls it again. A Host already running answers at once.
///
/// When this Mac has no Host, the one the app carries (`Contents/Resources/Host`, docs/host-in-app.md)
/// is installed: its owner token in the login keychain, a runtime staged into the Host's folder in
/// Application Support, and the app's LaunchAgent registered with SMAppService, which starts it now
/// and at every login. A Host installed from a checkout (`Host/scripts/install-launch-agent.sh`) is
/// left as it is.
@MainActor
enum HostInstall {
    /// Why the Host could not be started, in one line for the user.
    struct Failure: LocalizedError {
        var reason: String
        var errorDescription: String? { reason }
    }

    /// The call under way: a second caller waits for it rather than installing beside it.
    private static var running: Task<Void, Error>?

    /// Returns once the Host on this Mac answers; throws `Failure` when it cannot be installed or
    /// does not answer within `timeout`.
    static func ensure(timeout: Duration = .seconds(60)) async throws {
        if let running { return try await running.value }
        let task = Task { try await install(timeout: timeout) }
        running = task
        defer { running = nil }
        try await task.value
    }

    /// Whether the Host answers its health check, at the address the app connects to.
    nonisolated static func answers() async -> Bool {
        guard var parts = URLComponents(url: LocalHost.url, resolvingAgainstBaseURL: false) else { return false }
        parts.scheme = parts.scheme == "wss" ? "https" : "http"
        parts.path = "/healthz"
        parts.query = nil
        guard let url = parts.url else { return false }
        var request = URLRequest(url: url, timeoutInterval: 2)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (_, response) = try? await URLSession.shared.data(for: request) else { return false }
        return (response as? HTTPURLResponse)?.statusCode == 200
    }

    private static func install(timeout: Duration) async throws {
        // The test copy not given this Mac's Host does not ask it whether it runs either.
        guard LocalHost.usesOwnHost || pointedElsewhere else { throw Failure(reason: String(localized: "这台 Mac 的 Host 没有应答")) }
        if await answers() { return }
        if let carried = carried, !installedFromCheckout, !pointedElsewhere, managesHost {
            #if ORZEN_TEST_HOOKS
            // `-OrZenStageScript <path>`: the carried Node runs this in place of staging, before
            // anything is installed, so a test sees how a failing install is reported.
            if let script = UserDefaults.standard.string(forKey: "OrZenStageScript") {
                try await run(carried.appendingPathComponent("node").path, [script], failure: String(localized: "无法安装 Host"))
            }
            #endif
            try await keepToken()
            if !FileManager.default.fileExists(atPath: runtime.appendingPathComponent("state.json").path) {
                try await stage(carried)
            }
            try register()
        }
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: timeout)
        while clock.now < deadline {
            if await answers() { return }
            try await Task.sleep(for: .milliseconds(500))
        }
        throw Failure(reason: String(localized: "这台 Mac 的 Host 没有应答"))
    }

    /// After the app was updated, the Host it installed runs an older version than the one the app
    /// now carries: it is updated from it, as its update source is the app's copy. A Host installed
    /// from a checkout updates from there, as the user asks.
    static func follow(_ host: HostModel) async {
        guard carried != nil, !installedFromCheckout, !pointedElsewhere, managesHost, let commit = carriedCommit else { return }
        for _ in 0..<60 where !host.isConnected { try? await Task.sleep(for: .seconds(1)) }
        guard let version = host.connection.hello?.host.version, !version.contains("(\(commit),"), host.canUpdate else { return }
        host.updateHost()
    }

    /// The commit the carried Host was built from (its build.json), as the Host's version names it.
    private static var carriedCommit: String? {
        guard let file = carried?.appendingPathComponent("host/build.json"), let data = try? Data(contentsOf: file),
              let built = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return built["commit"] as? String
    }

    /// The Host the app carries; nil for a build without one.
    private static var carried: URL? {
        guard let folder = Bundle.main.resourceURL?.appendingPathComponent("Host", isDirectory: true),
              FileManager.default.isExecutableFile(atPath: folder.appendingPathComponent("node").path) else { return nil }
        return folder
    }

    /// Whether this copy installs the Host it carries and updates it: the test copy, opened to test
    /// something else, once put the Host on this Mac as a login item that went on running after the
    /// test (2026-12-04).
    private static var managesHost: Bool { LocalHost.usesOwnHost }

    private static var agent: SMAppService { SMAppService.agent(plistName: Identity.hostID + ".plist") }

    private static var support: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(Identity.hostFolder, isDirectory: true)
    }

    private static var runtime: URL { support.appendingPathComponent("runtime", isDirectory: true) }

    /// A LaunchAgent of the same name in ~/Library/LaunchAgents: a Host installed from a checkout.
    private static var installedFromCheckout: Bool {
        let agents = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents")
        return FileManager.default.fileExists(atPath: agents.appendingPathComponent(Identity.hostID + ".plist").path)
    }

    /// `-OrZenLocalHost` points the app at another Host, which it does not install.
    private static var pointedElsewhere: Bool {
        #if ORZEN_TEST_HOOKS
        UserDefaults.standard.string(forKey: "OrZenLocalHost") != nil
        #else
        false
        #endif
    }

    /// The owner token, made once: the Host's start script and the app read it with /usr/bin/security,
    /// which the item trusts, so neither is asked for access.
    private static func keepToken() async throws {
        guard LocalHost.password(Identity.hostID) == nil else { return }
        var bytes = [UInt8](repeating: 0, count: 16)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw Failure(reason: String(localized: "无法生成 Host 的令牌"))
        }
        let token = bytes.map { String(format: "%02x", $0) }.joined()
        try await run("/usr/bin/security", ["add-generic-password", "-a", NSUserName(), "-s", Identity.hostID, "-w", token, "-T", "/usr/bin/security"],
                      failure: String(localized: "无法把 Host 的令牌存进钥匙串"))
    }

    /// Stages the carried runtime as the launcher's first version, as the install script does.
    private static func stage(_ carried: URL) async throws {
        let node = carried.appendingPathComponent("node").path
        let source = carried.appendingPathComponent("host", isDirectory: true)
        let failure = String(localized: "无法安装 Host")
        try FileManager.default.createDirectory(at: runtime, withIntermediateDirectories: true)
        let version = try await run(node, ["--disable-warning=ExperimentalWarning", source.appendingPathComponent("scripts/stage-runtime.ts").path,
                                           "--source", source.path, "--root", runtime.path], failure: failure)
            .split(separator: "\n").last.map(String.init) ?? ""
        let launcher = runtime.appendingPathComponent("launcher", isDirectory: true)
        try FileManager.default.createDirectory(at: launcher, withIntermediateDirectories: true)
        let script = launcher.appendingPathComponent("launcher.ts")
        try? FileManager.default.removeItem(at: script)
        let staged = runtime.appendingPathComponent("versions/\(version)/launcher/launcher.ts")
        try FileManager.default.copyItem(at: staged, to: script)
        // The version's own copy installs it: the one just put in the launcher folder loads only once
        // the install has marked that folder's code as modules (launcher.ts).
        try await run(node, ["--disable-warning=ExperimentalWarning", staged.path, "--root", runtime.path, "--install", version], failure: failure)
    }

    private static func register() throws {
        switch agent.status {
        case .enabled: return
        case .requiresApproval:
            SMAppService.openSystemSettingsLoginItems()
            throw Failure(reason: String(localized: "在系统设置的“登录项”里允许 OrZen，再重试"))
        default:
            do { try agent.register() } catch {
                throw Failure(reason: String(localized: "无法启动 Host：\(error.localizedDescription)"))
            }
            if agent.status == .requiresApproval {
                SMAppService.openSystemSettingsLoginItems()
                throw Failure(reason: String(localized: "在系统设置的“登录项”里允许 OrZen，再重试"))
            }
        }
    }

    #if ORZEN_TEST_HOOKS
    /// Takes the installed Host off: its agent, folder, logs and token. For tests of the first launch.
    static func uninstall() async {
        try? await agent.unregister()
        let home = FileManager.default.homeDirectoryForCurrentUser
        try? FileManager.default.removeItem(at: support)
        try? FileManager.default.removeItem(at: home.appendingPathComponent("Library/Logs/\(Identity.hostFolder)"))
        _ = try? await run("/usr/bin/security", ["delete-generic-password", "-a", NSUserName(), "-s", Identity.hostID], failure: "")
    }
    #endif

    /// Runs a program to its end; its output, or `failure` with the line of its error output that
    /// says why. The whole error output then goes to the Host's install log.
    @discardableResult
    private nonisolated static func run(_ path: String, _ arguments: [String], failure: String) async throws -> String {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = arguments
        let output = Pipe(), errors = Pipe()
        process.standardOutput = output
        process.standardError = errors
        do { try process.run() } catch {
            record(failure, program: path, status: nil, errors: error.localizedDescription)
            throw Failure(reason: String(localized: "\(failure)：\(error.localizedDescription)"))
        }
        // Both are read while it runs: a program that fills a pipe waits until it is read.
        async let said = drain(output)
        async let complained = drain(errors)
        let (text, complaint) = await (said, complained)
        process.waitUntilExit()
        if process.terminationStatus == 0 { return text }
        record(failure, program: path, status: process.terminationStatus, errors: complaint + (text.isEmpty ? "" : "\n输出：\n" + text))
        guard let cause = cause(complaint) else { throw Failure(reason: failure) }
        throw Failure(reason: String(localized: "\(failure)：\(cause)"))
    }

    private nonisolated static func drain(_ pipe: Pipe) async -> String {
        await withCheckedContinuation { done in
            DispatchQueue.global().async { done.resume(returning: String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)) }
        }
    }

    /// The line of a failed program's error output that says why: what the staging script reports,
    /// or, when Node stopped on an uncaught error, that error's own line rather than the stack and
    /// the “Node.js v22…” line it ends with.
    nonisolated static func cause(_ complaint: String) -> String? {
        let lines = complaint.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let crashed = lines.last?.hasPrefix("Node.js v") == true
        let said = lines.filter { !$0.hasPrefix("at ") && !$0.hasPrefix("Node.js v") && !$0.hasPrefix("(Use `node") }
        let thrown = crashed ? said.last(where: { $0.range(of: #"^[A-Za-z]*Error( \[[A-Z0-9_]+\])?:"#, options: .regularExpression) != nil }) : nil
        guard let line = thrown ?? said.last(where: { $0.hasPrefix("暂存失败：") }) ?? said.last else { return nil }
        return line.hasPrefix("暂存失败：") ? String(line.dropFirst("暂存失败：".count)) : line
    }

    /// Adds a failed step to `install-<date>.log` in the Host's log folder, as the install scripts
    /// write theirs. Its arguments are left out: the token's step has the token among them.
    private nonisolated static func record(_ failure: String, program: String, status: Int32?, errors: String) {
        let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/\(Identity.hostFolder)", isDirectory: true)
        let day = Date().formatted(.iso8601.year().month().day().dateSeparator(.omitted))
        let file = folder.appendingPathComponent("install-\(day).log")
        let ended = status.map { "退出码 \($0)" } ?? "没能启动"
        let entry = "[\(Date().formatted(.iso8601))] \(failure)：\(program)，\(ended)\n\(errors)\n\n"
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        if let handle = try? FileHandle(forWritingTo: file) {
            handle.seekToEndOfFile()
            handle.write(Data(entry.utf8))
            try? handle.close()
        } else {
            try? Data(entry.utf8).write(to: file)
        }
    }
}
