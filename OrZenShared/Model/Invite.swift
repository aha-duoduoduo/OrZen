import CryptoKit
import Foundation
import OrZenKit

/// Invitations to the owner's devices (docs/connection.md), the one way a device without the owner's
/// key comes in: any device that has it makes one, a link and its QR code, and the new device takes
/// the owner's key and machines with it, from whichever machine it reaches, once, within ten minutes.
@MainActor
enum Invite {
    /// What the machines keep sealed for the new device.
    private struct Contents: Codable {
        /// The owner's key, raw, base64.
        var owner: String
        var machines: [OwnedMachine]
    }

    private struct Taken: Decodable {
        struct HostInfo: Decodable { var id: String; var name: String }
        var blob: String
        var host: HostInfo
    }

    /// A new invitation: its contents left on every machine reached now, which the link names.
    static func make(_ app: AppModel) async throws -> Invitation {
        guard let key = Owner.key else { throw HostErrorBody(code: "forbidden", message: String(localized: "这台设备还不能添加客户端：先用已有设备的邀请加入。")) }
        let secret = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        let contents = Contents(owner: key.rawRepresentation.base64EncodedString(), machines: Owner.machines)
        let blob = try InviteSeal.seal(try JSONEncoder().encode(contents), secret: secret)
        let id = InviteSeal.id(secret)
        var reached: [(host: HostModel, routes: [String])] = []
        for host in app.hosts where host.isConnected {
            guard let hostId = host.connection.hostId ?? host.connection.hello?.host.id,
                  let routes = Owner.machines.first(where: { $0.hostId == hostId })?.routes, !routes.isEmpty else { continue }
            guard (try? await host.request("devices.invite", ["id": .string(id), "blob": .string(blob)]) as JSONValue) != nil else { continue }
            reached.append((host, routes))
        }
        // The link names one machine, for a light QR code: one with a tunnel, which answers off its
        // network, a server, which stays on, first; the new device reaches the rest by the list it takes.
        let tunneled = { (routes: [String]) in routes.contains { $0.hasPrefix("tailcat:") } }
        let server = { (host: HostModel) in host.connection.hello?.host.platform == "linux" }
        let rank = { (machine: (host: HostModel, routes: [String])) in (tunneled(machine.routes) ? 2 : 0) + (server(machine.host) ? 1 : 0) }
        guard let chosen = reached.max(by: { rank($0) < rank($1) }) else { throw HostErrorBody(code: "offline", message: String(localized: "没有已连接的主机，无法创建邀请。")) }
        let routes = Array(chosen.routes.filter { !$0.hasPrefix("tailcat:") }.prefix(1)) + chosen.routes.filter { $0.hasPrefix("tailcat:") }.prefix(1)
        return Invitation(routes: routes, secret: InviteSeal.base64url(secret))
    }

    /// Error code when leaving cannot reach any current host; the UI offers leaving anyway.
    static let leaveOfflineCode = "leaveOffline"

    /// Takes what the invitation left, from the first host that answers; the host's name.
    /// `tries`: a host that does not answer is tried again every two seconds, as none does on the
    /// phone until the system let it reach the local network; one that answers and refuses is not.
    /// `leaving`: this device leaves the owner's devices it is among for the invitation's (the
    /// phone's 离开设备组): they take it out, its hosts go from here, and it comes in as a new device,
    /// the new key kept on it alone. It leaves only once the invitation is taken; until then nothing
    /// changes. Without `forceLeave`, at least one current host must be connected so it hears the
    /// revocation; when none can be reached (gone, reset, or this device was removed), this stops
    /// before taking the invitation so the caller can ask and call again with `forceLeave: true`.
    static func join(_ invitation: Invitation, into app: AppModel, tries: Int = 1, leaving: Bool = false, forceLeave: Bool = false) async throws -> String {
        guard let secret = InviteSeal.data(base64url: invitation.secret), let id = invitation.id else {
            throw HostErrorBody(code: "invalid", message: String(localized: "邀请链接不完整。"))
        }
        // The hosts left must hear it, or they would go on taking this device and notifying it: one
        // reconnecting (as just after joining, under the new certificate) is waited for a moment.
        if leaving, !forceLeave, Owner.key != nil {
            for _ in 0..<20 where !app.hosts.contains(where: \.isConnected) && app.hosts.contains(where: { $0.state == .idle || $0.state == .connecting }) {
                try await Task.sleep(for: .milliseconds(500))
            }
            if !app.hosts.contains(where: \.isConnected) {
                throw HostErrorBody(code: leaveOfflineCode, message: String(localized: "连不上原来的主机"))
            }
        }
        var failure: Error = HostErrorBody(code: "offline", message: String(localized: "无法连接邀请中的主机。"))
        for attempt in 0..<max(tries, 1) {
            if attempt > 0 { try await Task.sleep(for: .seconds(2)) }
            for route in invitation.routes.compactMap(Route.url) {
                guard let url = await Route.http(route, path: "/v2/invite") else { continue }
                do {
                    let taken = try JSONDecoder().decode(Taken.self, from: try await postJSON(["id": .string(id)], to: url, timeout: Route.timeout(route)))
                    let contents = try JSONDecoder().decode(Contents.self, from: try InviteSeal.open(taken.blob, secret: secret))
                    guard let raw = Data(base64Encoded: contents.owner) else { throw HostErrorBody(code: "invalid", message: String(localized: "邀请内容无效。")) }
                    let joining = try Curve25519.Signing.PrivateKey(rawRepresentation: raw)
                    if leaving, let current = Owner.current {
                        if current.id != Owner.id(of: joining) {
                            await leave(current, from: app)
                            try Owner.adopt(raw, machines: contents.machines, local: true)
                        } else if !app.hosts.contains(where: \.isConnected) {
                            // Re-invited to the same owner after this device was removed or lost its
                            // hosts: drop stale tokens and start over with a new device identity.
                            for record in app.machines { app.removeMachine(record.id, forgetting: false) }
                            Owner.newIdentity()
                            try Owner.adopt(raw, machines: contents.machines, local: current.local)
                        } else {
                            try Owner.adopt(raw, machines: contents.machines)
                        }
                    } else {
                        try Owner.adopt(raw, machines: contents.machines)
                    }
                    app.ownerArrived()
                    return taken.host.name
                } catch let error as HostErrorBody {
                    throw error
                } catch {
                    failure = error
                }
            }
        }
        throw failure
    }

    /// Takes this device out of the owner's devices of `key`: the hosts reached are told, and pass
    /// it on; they stop taking it and notifying it. Its hosts go from here, the key is no longer
    /// used here (kept in iCloud Keychain for the others), and it starts over as a new device.
    private static func leave(_ key: Owner.Key, from app: AppModel) async {
        if let revocation = try? Owner.revocation(of: Owner.deviceId) {
            // The host answers as it lets this device go, or closes on it first: either way it was told.
            for host in app.hosts where host.isConnected {
                let _: JSONValue? = try? await host.request("machines.revoke", ["revocation": revocation])
            }
        }
        for record in app.machines { app.removeMachine(record.id, forgetting: false) }
        for other in Owner.keys { Owner.leave(other) }
        Owner.newIdentity()
    }
}
