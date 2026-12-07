import Foundation

/// The Host installed on this Mac (`Host/scripts/install-launch-agent.sh`): it listens on the
/// identity's port and keeps its owner token in the login keychain under the identity's Host id.
enum LocalHost {
    static let key = "local"
    /// `-OrZenLocalHost <address>` points the app at another Host on this Mac, such as an empty
    /// one to see what a first launch looks like.
    #if ORZEN_TEST_HOOKS
    static let url = UserDefaults.standard.string(forKey: "OrZenLocalHost").flatMap(URL.init(string:))
        ?? own
    #else
    static let url = own
    #endif
    private static let own = URL(string: "ws://127.0.0.1:\(Identity.hostPort)/v2/socket")!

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
