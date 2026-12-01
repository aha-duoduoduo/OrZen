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
        if await answers() { return }
        if let carried = carried, !installedFromCheckout, !pointedElsewhere {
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
        guard carried != nil, !installedFromCheckout, !pointedElsewhere, let commit = carriedCommit else { return }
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
        try FileManager.default.copyItem(at: runtime.appendingPathComponent("versions/\(version)/launcher/launcher.ts"), to: script)
        try await run(node, ["--disable-warning=ExperimentalWarning", script.path, "--root", runtime.path, "--install", version], failure: failure)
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

    /// Runs a program to its end; its output, or `failure` with the last line it wrote to stderr.
    @discardableResult
    private nonisolated static func run(_ path: String, _ arguments: [String], failure: String) async throws -> String {
        try await withCheckedThrowingContinuation { continuation in
            let process = Process()
            process.executableURL = URL(fileURLWithPath: path)
            process.arguments = arguments
            let output = Pipe(), errors = Pipe()
            process.standardOutput = output
            process.standardError = errors
            process.terminationHandler = { process in
                let said = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                let complaint = String(decoding: errors.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
                    .split(separator: "\n").last.map(String.init) ?? ""
                if process.terminationStatus == 0 { continuation.resume(returning: said) }
                else { continuation.resume(throwing: Failure(reason: complaint.isEmpty ? failure : String(localized: "\(failure)：\(complaint)"))) }
            }
            do { try process.run() } catch { continuation.resume(throwing: Failure(reason: failure)) }
        }
    }
}
