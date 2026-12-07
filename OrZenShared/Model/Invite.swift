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

    /// Leaving a group asks that one of its machines is there to hear it: connected already, it is;
    /// else each one not connected tries now, all its routes at once, and this waits until one
    /// connects or each has failed once (its tunnel waits 20 seconds).
    private static func reachPrevious(_ app: AppModel, reaching: (Bool) -> Void) async throws {
        guard !app.hosts.contains(where: \.isConnected) else { return Perf.log.info("previous hosts connected already") }
        reaching(true)
        defer { reaching(false) }
        let waiting = app.hosts.map { ($0, $0.connection.failures) }
        for host in app.hosts { host.connection.recheck() }
        let started = ContinuousClock.now
        while !app.hosts.contains(where: \.isConnected), waiting.contains(where: { $0.connection.failures == $1 }), .now < started + .seconds(30) {
            try await Task.sleep(for: .milliseconds(100))
        }
        Perf.log.info("previous hosts \(app.hosts.contains(where: \.isConnected) ? "reached" : "not reached", privacy: .public) in \(Perf.milliseconds(since: started), format: .fixed(precision: 0)) ms")
    }

    /// Takes the invitation, then changes membership once the new local identity can be read back.
    /// A phone asks before clearing an unreachable group or a group paired without a shared key.
    static func join(_ invitation: Invitation, into app: AppModel, tries: Int = 1, leaving: Bool = false,
                     forceLeave: Bool = false, reaching: (Bool) -> Void = { _ in }, willCommit: () -> Void = {},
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
            try await reachPrevious(app, reaching: reaching)
            #if ORZEN_TEST_HOOKS
            if UserDefaults.standard.bool(forKey: "OrZenWaitForInviteEdit") {
                try await Task.sleep(for: .seconds(8))
            }
            #endif
            try Task.checkCancellation()
            if !app.hosts.contains(where: \.isConnected) {
                throw HostErrorBody(code: leaveOfflineCode, message: String(localized: "无法连接到原主机"))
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
        // As the machine tells them, its tunnel's last, whichever route took the invitation.
        let routes = Route.ordered(named.routes + [route])
        let source = OwnedMachine(hostId: taken.host.id, name: taken.host.name, routes: routes, updatedAt: now)
        let sameGroup = previous?.id == Owner.id(of: next)
        // A host taken out here is not kept, though the device that sent the invitation still lists it.
        let out = sameGroup ? Set(Owner.revokingHosts) : []
        let machines = [source] + contents.machines.filter { $0.hostId != source.hostId && !$0.routes.isEmpty && !out.contains($0.hostId) }
        willCommit()
        if leaving, forceLeave || !sameGroup {
            switching = true
            defer { switching = false; Owner.discardStagedGroup() }
            let previousDevice = previous.map { _ in Owner.deviceId }
            let revocation = sameGroup ? nil : try previousDevice.flatMap { try Owner.revocation(of: $0) }
            let staged = try Owner.stageJoining(next, machines: machines, previousDevice: sameGroup ? previousDevice : nil)
            try await retirePush()
            try Owner.activate(staged)
            // The host the invitation came from is one of the owner's again, taken out here before or not.
            Owner.revokedHost(source.hostId)
            app.replaceMembership(previous: membership, revocation: revocation)
            refreshPush()
        } else {
            try Owner.adopt(raw, machines: machines)
            Owner.revokedHost(source.hostId)
            app.ownerArrived()
        }
        // The route that took the invitation led to the machine just now: its token is asked there first.
        app.learnRoutes(of: source.hostId) { $0.learn(told: routes, via: Route.url(route)) }
        return taken.host.name
    }

    private static var busy: HostErrorBody {
        HostErrorBody(code: "busy", message: String(localized: "另一份邀请正在加入。请稍后重试。"))
    }

    /// Takes the invitation by its routes in order. Something other than a Host that has it may
    /// answer at one (another machine's Host, a web server, the same address on another network):
    /// the next is tried. Once every route answered, a refusal is the answer; while one did not,
    /// all are tried again, and after the last try that it could not be reached is: the refusal
    /// may be another Host's, which never had the invitation (2026-12-07, a Host at an
    /// invitation's first address ended the try before its tunnel's).
    private static func take(_ invitation: Invitation, id: String, secret: Data, claim: String,
                             tries: Int) async throws -> (Taken, Contents, String) {
        let unreachable = HostErrorBody(code: "offline", message: String(localized: "无法连接邀请中的主机。"))
        var refusal: HostErrorBody?
        for attempt in 0..<max(tries, 1) {
            if attempt > 0 { try await Task.sleep(for: .seconds(2)) }
            var answered = true
            for text in invitation.routes {
                try Task.checkCancellation()
                guard let route = Route.url(text), let url = await Route.http(route, path: "/v2/invite") else {
                    answered = false
                    continue
                }
                do {
                    try Task.checkCancellation()
                    let data = try await postJSON(["id": .string(id), "claim": .string(claim)], to: url, timeout: Route.timeout(route))
                    let taken = try JSONDecoder().decode(Taken.self, from: data)
                    let contents = try JSONDecoder().decode(Contents.self, from: try InviteSeal.open(taken.blob, secret: secret))
                    return (taken, contents, text)
                } catch let error as HostErrorBody {
                    refusal = refusal ?? error
                } catch is URLError {
                    try Task.checkCancellation()
                    answered = false
                } catch {
                    // An answer that is no invitation, as a web page's.
                    try Task.checkCancellation()
                }
            }
            guard answered else { continue }
            guard let refusal else { throw unreachable }
            if refusal.code == "not_found" {
                throw HostErrorBody(code: refusal.code, message: String(localized: "邀请已过期或无法继续领取。请让邀请方重新发送邀请链接。"))
            }
            throw refusal
        }
        throw unreachable
    }
}
