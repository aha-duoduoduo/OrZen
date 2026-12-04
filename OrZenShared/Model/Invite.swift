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
                  let routes = contents.machines.first(where: { $0.hostId == hostId })?.routes, !routes.isEmpty else { continue }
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

    static let leaveOfflineCode = "leaveOffline"
    static let leaveLegacyCode = "leaveLegacy"

    // Only one invitation may replace the membership at a time, including across iPad windows.
    private(set) static var switching = false

    /// Takes the invitation, then changes membership once the new local identity can be read back.
    /// A phone asks before clearing an unreachable group or a group paired without a shared key.
    static func join(_ invitation: Invitation, into app: AppModel, tries: Int = 1, leaving: Bool = false,
                     forceLeave: Bool = false, willCommit: () -> Void = {},
                     retirePush: () async throws -> Void = {}, refreshPush: () -> Void = {}) async throws -> String {
        guard let secret = InviteSeal.data(base64url: invitation.secret), let id = invitation.id else {
            throw HostErrorBody(code: "invalid", message: String(localized: "邀请链接不完整。"))
        }
        guard !switching else { throw busy }
        let membership = Owner.joinedDeviceID
        let previous = Owner.current
        if leaving, !forceLeave {
            guard previous != nil else {
                throw HostErrorBody(code: leaveLegacyCode, message: String(localized: "这台设备使用旧配对"))
            }
            for _ in 0..<20 where !app.hosts.contains(where: \.isConnected) && app.hosts.contains(where: { $0.state == .idle || $0.state == .connecting }) {
                try await Task.sleep(for: .milliseconds(500))
            }
            #if ORZEN_TEST_HOOKS
            if UserDefaults.standard.bool(forKey: "OrZenWaitForInviteEdit") {
                try await Task.sleep(for: .seconds(8))
            }
            #endif
            try Task.checkCancellation()
            if !app.hosts.contains(where: \.isConnected) {
                throw HostErrorBody(code: leaveOfflineCode, message: String(localized: "连不上原来的主机"))
            }
        }
        let claim = try Owner.invitationClaim(for: id)
        let (taken, contents, route) = try await take(invitation, id: id, secret: secret, claim: claim, tries: tries)
        try Task.checkCancellation()
        guard !switching, membership == Owner.joinedDeviceID, previous?.id == Owner.current?.id else { throw busy }
        guard let raw = Data(base64Encoded: contents.owner), let next = try? Curve25519.Signing.PrivateKey(rawRepresentation: raw) else {
            throw HostErrorBody(code: "invalid", message: String(localized: "邀请内容无效。"))
        }
        let now = ISO8601DateFormatter().string(from: .now)
        guard let named = contents.machines.first(where: { $0.hostId == taken.host.id }) else {
            throw HostErrorBody(code: "invalid", message: String(localized: "邀请内容无效。"))
        }
        let routes = [route] + named.routes.filter { Route.url($0) != Route.url(route) }
        let source = OwnedMachine(hostId: taken.host.id, name: taken.host.name, routes: routes, updatedAt: now)
        let machines = [source] + contents.machines.filter { $0.hostId != source.hostId && !$0.routes.isEmpty }
        willCommit()
        let sameGroup = previous?.id == Owner.id(of: next)
        if leaving, forceLeave || !sameGroup {
            switching = true
            defer { switching = false; Owner.discardStagedGroup() }
            let previousDevice = previous.map { _ in Owner.deviceId }
            let revocation = sameGroup ? nil : try previousDevice.flatMap { try Owner.revocation(of: $0) }
            let staged = try Owner.stageJoining(next, machines: machines, previousDevice: sameGroup ? previousDevice : nil)
            try await retirePush()
            try Owner.activate(staged)
            app.replaceMembership(previous: membership, revocation: revocation)
            refreshPush()
        } else {
            try Owner.adopt(raw, machines: machines)
            app.ownerArrived()
        }
        return taken.host.name
    }

    private static var busy: HostErrorBody {
        HostErrorBody(code: "busy", message: String(localized: "另一份邀请正在加入。请稍后重试。"))
    }

    private static func take(_ invitation: Invitation, id: String, secret: Data, claim: String,
                             tries: Int) async throws -> (Taken, Contents, String) {
        var failure: Error = HostErrorBody(code: "offline", message: String(localized: "无法连接邀请中的主机。"))
        for attempt in 0..<max(tries, 1) {
            if attempt > 0 { try await Task.sleep(for: .seconds(2)) }
            for text in invitation.routes {
                try Task.checkCancellation()
                guard let route = Route.url(text), let url = await Route.http(route, path: "/v2/invite") else { continue }
                do {
                    try Task.checkCancellation()
                    let data = try await postJSON(["id": .string(id), "claim": .string(claim)], to: url, timeout: Route.timeout(route))
                    let taken = try JSONDecoder().decode(Taken.self, from: data)
                    let contents = try JSONDecoder().decode(Contents.self, from: try InviteSeal.open(taken.blob, secret: secret))
                    return (taken, contents, text)
                } catch let error as HostErrorBody {
                    if error.code == "not_found" {
                        throw HostErrorBody(code: error.code, message: String(localized: "邀请已过期或无法继续领取。请让邀请方重新发送邀请链接。"))
                    }
                    throw error
                } catch {
                    try Task.checkCancellation()
                    failure = error
                }
            }
        }
        throw failure
    }
}
