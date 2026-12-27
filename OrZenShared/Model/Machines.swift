import Foundation
import Network
import OrZenKit

/// A machine this app reaches besides its own Mac (`docs/connection.md`): its routes, tried in
/// order, and the Host's id once known. The list is kept in the app's settings, filled from the
/// owner's machines synced to every device (`Owner.machines`); the token each machine gave this
/// device is in the keychain (`Keychain.machines`), never in the list.
struct MachineRecord: Codable, Equatable, Identifiable {
    /// The app's own key for it: the cache folder's name and the keychain account.
    var id: String
    var hostId: String?
    var name: String
    var routes: [String]
    var told: [String]?
    var reached: [String: Date]?

    var urls: [URL] { routes.compactMap(Route.url) }
    var lastReachedFirst: [URL] {
        let seen = reached ?? [:]
        let last = { (url: URL) in seen[url.absoluteString] ?? .distantPast }
        return urls.enumerated().sorted { a, b in last(a.element) != last(b.element) ? last(a.element) > last(b.element) : a.offset < b.offset }.map(\.element)
    }

    static let keptAddresses = 6

    mutating func learn(tunnel route: String) -> Bool {
        guard !routes.contains(route) else { return false }
        routes = routes.filter { !Route.isTunnel($0) } + [route]
        return true
    }

    mutating func learn(told now: [String], via route: URL?) -> Bool {
        let before = self
        if let route { reached = (reached ?? [:]).merging([route.absoluteString: Date()]) { $1 } }
        if !now.isEmpty {
            let telling = now.compactMap(Route.url)
            let local = telling.filter { !HostConnection.isTunnel($0) }
            let ports = Set(local.compactMap(\.port))
            let names = Set((told?.compactMap(Route.url) ?? urls.filter { !HostConnection.isTunnel($0) && $0.port.map(ports.contains) == true }).filter { !Route.isAddress($0) })
            let seen = reached ?? [:]
            let last = { (url: URL) in seen[url.absoluteString] ?? .distantPast }
            var others = urls.filter { url in !HostConnection.isTunnel(url) && !telling.contains(url) && !names.contains(url) }
            others = others.enumerated().sorted { a, b in last(a.element) != last(b.element) ? last(a.element) > last(b.element) : a.offset < b.offset }.map(\.element)
            let kept = Set(others.filter(Route.isAddress).prefix(Self.keptAddresses))
            others = others.filter { !Route.isAddress($0) || kept.contains($0) }
            let tunnel = telling.first(where: HostConnection.isTunnel) ?? urls.first(where: HostConnection.isTunnel)
            let next = local.filter(Route.isAddress) + local.filter { !Route.isAddress($0) } + others + (tunnel.map { [$0] } ?? [])
            routes = Route.unique(next.map(\.absoluteString))
            told = now
            let gone = Set(routes)
            reached = reached?.filter { gone.contains($0.key) }
        }
        return self != before
    }
}

extension MachineRecord {
    init(_ owned: OwnedMachine) {
        self.init(id: owned.hostId, hostId: owned.hostId, name: owned.name, routes: Route.ordered(owned.routes), told: owned.routes)
    }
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
        #endif
        guard let data = UserDefaults.standard.data(forKey: key(Owner.joinedDeviceID)) else { return [] }
        return (try? JSONDecoder().decode([MachineRecord].self, from: data)) ?? []
    }

    /// Whether the machines the owner's list names are added to this device's. Not with
    /// `-OrZenTestMachines`: its list is the whole of them, and its records have no Host id until
    /// they answer, so the list named them again as other machines, their conversations listed
    /// twice (the demo Hosts, 2026-12-06: always once relaunched, now and then on a fresh launch
    /// when another Host told of one before it answered).
    static var addsOwned: Bool {
        #if ORZEN_TEST_HOOKS
        return UserDefaults.standard.string(forKey: "OrZenTestMachines") == nil
        #else
        return true
        #endif
    }

    static func save(_ records: [MachineRecord]) {
        UserDefaults.standard.set(try? JSONEncoder().encode(records), forKey: key(Owner.joinedDeviceID))
    }

    static func clear(_ membership: String?, machines: [MachineRecord]) {
        UserDefaults.standard.removeObject(forKey: key(membership))
        for machine in machines { Keychain.machines.remove(tokenAccount(machine.id, membership: membership)) }
    }

    nonisolated static func token(for account: String) -> String? {
        #if ORZEN_TEST_HOOKS
        if UserDefaults.standard.string(forKey: "OrZenTestMachines") != nil { return "test" }
        #endif
        return Keychain.machines.read(account)
    }
}

/// A machine that a command from a host's settings installed, as that host reports it: where it
/// answers and its owner token, for adding it.
struct InstalledMachine: Decodable, Sendable {
    var hostId: String
    var name: String
    var routes: [String]
    var token: String
}

struct InstalledMachines: Decodable, Sendable {
    var installs: [InstalledMachine]
}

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
        // Another machine's Host takes TLS only; an address kept from before it did is asked so too.
        if parts.scheme == "ws", !isHere(parts.host ?? "") { parts.scheme = "wss" }
        if parts.path.isEmpty || parts.path == "/" { parts.path = "/v2/socket" }
        return parts.url
    }

    /// This device itself, where a connection stays plain.
    private static func isHere(_ host: String) -> Bool { host == "localhost" || IPv4Address(host) != nil && host.hasPrefix("127.") || host == "::1" || host == "[::1]" }

    static func label(_ url: URL) -> String {
        if HostConnection.isTunnel(url) { return "Tailcat" }
        guard let host = url.host else { return url.absoluteString }
        return url.port.map { "\(host):\($0)" } ?? host
    }

    static func tunnelAddress(_ url: URL) -> String? {
        guard HostConnection.isTunnel(url) else { return nil }
        let address = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return address.isEmpty ? nil : address
    }

    static func reachable(_ url: URL) async throws -> URL {
        guard HostConnection.isTunnel(url) else { return url }
        guard let open = HostConnection.openTunnel else { throw URLError(.unsupportedURL) }
        return try await open(url)
    }

    static func isTunnel(_ text: String) -> Bool { url(text).map(HostConnection.isTunnel) == true }

    /// Whether a route is an address (IPv4 or IPv6) rather than a name.
    static func isAddress(_ url: URL) -> Bool {
        guard let host = url.host else { return false }
        return host.contains(":") || host.split(separator: ".").count == 4 && host.allSatisfy { $0.isNumber || $0 == "." }
    }

    static func ordered(_ routes: [String]) -> [String] {
        unique(routes.filter { !isTunnel($0) } + routes.filter(isTunnel))
    }

    static func unique(_ routes: [String]) -> [String] {
        var seen = Set<URL>()
        return routes.filter { route in Route.url(route).map { seen.insert($0).inserted } ?? false }
    }

    static func timeout(_ url: URL) -> TimeInterval { HostConnection.isTunnel(url) ? 25 : 5 }
}
