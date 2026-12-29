import Foundation
import Network
import OrZenKit
import OrZenTunnel

/// Routes through the tunnel (`Tunnel/`, `docs/connection.md`): a forward from a local port to the
/// Host, for `HostConnection` to connect to as to any address. The library decides between a
/// direct path and the relay itself; the setting here only says never to try a direct one.
enum Tunnel {
    struct Status: Decodable, Equatable {
        var port: Int?
        var state: String?
        var path: String?
        var rttMs: Int?
        var loss: Int?
        /// Why the path is not direct, once known (`Why` in Tunnel/forward.go).
        var why: String?
        var relayOnly: Bool?
        var error: String?
    }

    private static let relayOnlyKey = "orzen.tunnel.relayOnly"

    static func install() {
        OZTunnelSetRelayOnly(relayOnly ? 1 : 0)
        if let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first {
            caches.appendingPathComponent("orzen-tunnel.log").path.withCString { OZTunnelKeepJournal(UnsafeMutablePointer(mutating: $0)) }
        }
        HostConnection.openTunnel = { route in
            guard let address = Route.tunnelAddress(route) else { throw URLError(.badURL) }
            return try await localURL(address: address)
        }
    }

    static var relayOnly: Bool {
        get { UserDefaults.standard.bool(forKey: relayOnlyKey) }
        set {
            UserDefaults.standard.set(newValue, forKey: relayOnlyKey)
            DispatchQueue.global(qos: .userInitiated).async { OZTunnelSetRelayOnly(newValue ? 1 : 0) }
        }
    }

    private static func localURL(address: String) async throws -> URL {
        let status = try await Task.detached(priority: .userInitiated) { try open(address) }.value
        guard let port = status.port, let url = URL(string: "ws://127.0.0.1:\(port)/v2/socket") else {
            throw HostErrorBody(code: "offline", message: status.error ?? String(localized: "隧道没有启动"))
        }
        return url
    }

    private static func open(_ address: String) throws -> Status {
        let answer = address.withCString { OZTunnelOpen(UnsafeMutablePointer(mutating: $0)) }
        guard let status = decode(answer) else { throw HostErrorBody(code: "offline", message: String(localized: "隧道没有启动")) }
        if status.port == nil, let error = status.error { throw HostErrorBody(code: "offline", message: error) }
        return status
    }

    static func status(address: String) -> Status? {
        decode(address.withCString { OZTunnelStatus(UnsafeMutablePointer(mutating: $0)) })
    }

    /// What was measured holds for the network it was measured on. The system reports a path many
    /// times over with nothing different, and starting over costs every tunnel its connections:
    /// only a change in how the device is connected counts.
    @MainActor private static var lastPath: String?

    @MainActor static func pathUpdated(_ path: NWPath) {
        let now = "\(path.status) \(path.availableInterfaces.map(\.name).sorted()) \(path.gateways.map(\.debugDescription).sorted())"
        defer { lastPath = now }
        guard let lastPath, lastPath != now else { return }
        DispatchQueue.global(qos: .utility).async { OZTunnelNetworkChanged() }
    }

    private static func decode(_ text: UnsafeMutablePointer<CChar>?) -> Status? {
        guard let text else { return nil }
        defer { OZTunnelFree(text) }
        return try? JSONDecoder().decode(Status.self, from: Data(String(cString: text).utf8))
    }

    static func label(_ status: Status?) -> String {
        var parts = ["Tailcat"]
        switch status?.path {
        case "direct": parts.append(String(localized: "直连"))
        case "relay": parts.append(String(localized: "中继"))
        default: break
        }
        if let rtt = status?.rttMs, rtt > 0 { parts.append("\(rtt) ms") }
        return parts.joined(separator: " · ")
    }

    /// Beside the route itself, inside a machine's settings: which way it goes, and why not directly.
    static func way(_ status: Status?) -> String? {
        switch status?.path {
        case "direct": return String(localized: "直连")
        case "relay":
            let why: String? = switch status?.why {
            case "set": String(localized: "用户设置")
            case "loss": String(localized: "直连丢包 \(status?.loss ?? 0)%")
            case "unsteady": String(localized: "直连不稳定")
            case "none": String(localized: "直连未找到")
            default: nil
            }
            return [String(localized: "中继"), why].compactMap { $0 }.joined(separator: " · ")
        default: return nil
        }
    }
}
