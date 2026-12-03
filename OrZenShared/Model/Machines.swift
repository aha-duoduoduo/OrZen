import Foundation
import OrZenKit

/// A machine this app reaches besides its own Mac (`docs/connection.md`): its routes, tried in
/// order, and the Host's id once known. The list is kept in the app's settings, filled from the
/// owner's machines synced to every device (`Owner.machines`); the token each machine gave this
/// device is in the keychain (`Keychain.machines`), never in the list.
struct MachineRecord: Codable, Equatable, Identifiable {
    /// The app's own key for it: the cache folder's name and the keychain account.
    var id: String
    var hostId: String?
    /// The name its Host last told, shown while it does not answer.
    var name: String
    var routes: [String]

    var urls: [URL] { routes.compactMap(Route.url) }
}

@MainActor
enum MachineStore {
    private static func key(_ membership: String?) -> String {
        membership.map { "orzen.machines." + $0 } ?? "orzen.machines"
    }

    static func tokenAccount(_ id: String, membership: String?) -> String {
        membership.map { $0 + "|" + id } ?? id
    }

    static func load() -> [MachineRecord] {
        #if ORZEN_TEST_HOOKS
        // `-OrZenTestMachines "HK=ws://127.0.0.1:1/v2/socket,…"`, with `-OrZenLocalHost`: temporary Hosts to see several machines.
        if let test = UserDefaults.standard.string(forKey: "OrZenTestMachines") {
            return test.split(separator: ",").map { entry in
                let parts = entry.split(separator: "=", maxSplits: 1).map(String.init)
                return MachineRecord(id: "test-\(parts[0])", hostId: nil, name: parts[0], routes: [parts[1]])
            }
        }
        if Owner.joinedDeviceID == nil, let value = UserDefaults.standard.string(forKey: "OrZenLegacyPairing"),
           let data = Data(base64Encoded: value), let record = try? JSONDecoder().decode(MachineRecord.self, from: data),
           UserDefaults.standard.data(forKey: key(nil)) == nil {
            Keychain.machines.write("test-paired-device", for: record.id)
            return [record]
        }
        #endif
        guard let data = UserDefaults.standard.data(forKey: key(Owner.joinedDeviceID)) else { return [] }
        return (try? JSONDecoder().decode([MachineRecord].self, from: data)) ?? []
    }

    static func save(_ records: [MachineRecord]) {
        UserDefaults.standard.set(try? JSONEncoder().encode(records), forKey: key(Owner.joinedDeviceID))
    }

    static func clear(_ membership: String?, machines: [MachineRecord]) {
        UserDefaults.standard.removeObject(forKey: key(membership))
        for machine in machines { Keychain.machines.remove(tokenAccount(machine.id, membership: membership)) }
    }

    /// A machine's token: `test` for the temporary Hosts of `-OrZenTestMachines`.
    nonisolated static func token(for account: String) -> String? {
        #if ORZEN_TEST_HOOKS
        if UserDefaults.standard.string(forKey: "OrZenTestMachines") != nil { return "test" }
        #endif
        return Keychain.machines.read(account)
    }
}

/// A route as typed: `host:port`, a `ws://` or `wss://` address, or an `http(s)://` one, which
/// becomes the Host's socket address; or a Tailcat address, `tc…` alone or as the Host tells it.
enum Route {
    private static let tunnelPrefix = "tailcat://tunnel/"

    static func url(_ text: String) -> URL? {
        var text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        if text.hasPrefix(tunnelPrefix) { return URL(string: text) }
        if text.hasPrefix("tc"), !text.contains(":"), !text.contains("."), text.count > 40 { return URL(string: tunnelPrefix + text) }
        if !text.contains("://") { text = "ws://" + text }
        guard var parts = URLComponents(string: text), parts.host?.isEmpty == false else { return nil }
        switch parts.scheme?.lowercased() {
        case "http", "ws": parts.scheme = "ws"
        case "https", "wss": parts.scheme = "wss"
        default: return nil
        }
        if parts.port == nil, parts.scheme == "ws" { parts.port = Identity.hostPort }
        if parts.path.isEmpty || parts.path == "/" { parts.path = "/v2/socket" }
        return parts.url
    }

    /// How a route is shown: the address and port, without the scheme and the socket's path.
    static func label(_ url: URL) -> String {
        if HostConnection.isTunnel(url) { return "Tailcat" }
        guard let host = url.host else { return url.absoluteString }
        return url.port.map { "\(host):\($0)" } ?? host
    }

    /// The Tailcat address in a route through the tunnel.
    static func tunnelAddress(_ url: URL) -> String? {
        guard HostConnection.isTunnel(url) else { return nil }
        let address = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return address.isEmpty ? nil : address
    }

    /// An address that reaches a route over plain HTTP, the tunnel's local end for one through it.
    static func reachable(_ url: URL) async throws -> URL {
        guard HostConnection.isTunnel(url) else { return url }
        guard let open = HostConnection.openTunnel else { throw URLError(.unsupportedURL) }
        return try await open(url)
    }

    /// How long to wait for an answer from a route over HTTP.
    static func timeout(_ url: URL) -> TimeInterval { HostConnection.isTunnel(url) ? 25 : 5 }
}
