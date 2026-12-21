import Foundation

/// The Host installed on this Mac (`Host/scripts/install-launch-agent.sh`): it listens on the
/// identity's port and keeps its owner token in the login keychain under the identity's Host id.
enum LocalHost {
    static let key = "local"
    #if ORZEN_TEST_HOOKS
    static let url = UserDefaults.standard.string(forKey: "OrZenLocalHost").flatMap(URL.init(string:))
        ?? own
    #else
    static let url = own
    #endif
    private static let own = URL(string: "ws://127.0.0.1:\(Identity.hostPort)/v2/socket")!

    /// The id this Mac's Host writes in its data folder (`Host/src/server/http.ts`, HOST_ID_FILE):
    /// the connection takes no other host answering at 127.0.0.1 for it, as when another program
    /// took that address at the Host's port (2026-12-19). A Host from before the file is known by
    /// the id it answered last; none only before it ever answered, or for the test copy pointed
    /// at another Host.
    static func hostId() -> String? {
        #if ORZEN_TEST_HOOKS
        if UserDefaults.standard.string(forKey: "OrZenLocalHost") != nil { return nil }
        #endif
        guard usesOwnHost else { return nil }
        let file = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(Identity.hostFolder, isDirectory: true).appendingPathComponent("host-id")
        let id = (try? String(contentsOf: file, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return id.isEmpty ? UserDefaults.standard.string(forKey: AppModel.ownHostKey) : id
    }

    static func token() -> String? {
        #if ORZEN_TEST_HOOKS
        if UserDefaults.standard.string(forKey: "OrZenLocalHost") != nil { return "test" }
        #endif
        return usesOwnHost ? password(Identity.hostID) : nil
    }

    /// The test copy takes this Mac's own Host only when opened with `-OrZenInstallHost YES`, and
    /// shows it as offline otherwise; the argument alone counts, not a setting kept from it.
    static var usesOwnHost: Bool {
        !Identity.isTestCopy
            || (UserDefaults.standard.volatileDomain(forName: UserDefaults.argumentDomain)["OrZenInstallHost"] as? String) == "YES"
    }

    /// A password of this Mac's own services from the login keychain, read through
    /// `/usr/bin/security`, which the items trust, so no access prompt appears.
    static func password(_ service: String) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/security")
        process.arguments = ["find-generic-password", "-a", NSUserName(), "-s", service, "-w"]
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return nil }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { return nil }
        let token = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return token.isEmpty ? nil : token
    }
}
