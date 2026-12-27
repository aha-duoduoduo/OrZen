import CryptoKit
import Foundation
import Security

/// Who answers at an encrypted route, told before it is given a token (docs/connection.md,
/// "局域网加密"). A Host makes its certificate itself, so no authority vouches for it: the owner's key
/// does, by what the certificate carries (`Host/src/server/tls.ts` writes it), or, for a Host not
/// among the owner's yet, its knowing the token. Either names one TLS key, and connections that
/// carry a token are then held to that key.
public enum HostTrust {
    /// The owner's public keys on this device, base64url. The app sets this.
    nonisolated(unsafe) public static var owners: (@Sendable () async -> [String])?

    public struct Checked: Sendable {
        /// The TLS key the machine is held to; nil on a plain route, which stays on this device, and
        /// for a proxy with a certificate the system trusts.
        public var key: Data?
        public var hostId: String?
    }

    static var unconfirmed: HostErrorBody { HostErrorBody(code: "invalid", message: String(localized: "不能确认这是你的主机", bundle: .module)) }
    /// As it is added: a token mistyped, most likely.
    static var notKnowingToken: HostErrorBody { HostErrorBody(code: "forbidden", message: String(localized: "令牌不对，或者这不是你的主机", bundle: .module)) }
    static var otherMachine: HostErrorBody { HostErrorBody(code: "invalid", message: String(localized: "这个地址连到了另一台主机", bundle: .module)) }
    static var outdated: HostErrorBody { HostErrorBody(code: "version", message: String(localized: "这台主机的 Host 需要更新", bundle: .module)) }

    /// Asks at `address` whether `hostId` answers there. Not known yet, a machine shows it knows the
    /// token being added: one of the owner's own, taken out since, could not pass for it.
    public static func check(_ address: URL, hostId: String?, token: String?, timeout: TimeInterval) async throws -> Checked {
        guard address.scheme == "wss" else {
            let id = try await health(address, session: .shared, timeout: timeout)
            guard hostId == nil || id == hostId else { throw otherMachine }
            return Checked(key: nil, hostId: id)
        }
        let caller = Caller(owners: await owners?() ?? [])
        let session = URLSession(configuration: .ephemeral, delegate: caller, delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let id: String?
        do {
            id = try await health(address, session: session, timeout: timeout)
        } catch let error as URLError where error.code == .secureConnectionFailed || error.code == .networkConnectionLost {
            guard let id = await plainHost(at: address, timeout: timeout) else { throw error }
            throw hostId == nil || id == hostId ? outdated : otherMachine
        }
        switch caller.found {
        case .proven(let key, let proven) where hostId != nil || token == nil:
            guard hostId == nil || proven == hostId else { throw otherMachine }
            return Checked(key: key, hostId: proven)
        case .proven(let key, _), .unknown(let key):
            guard let token, let shown = try await prove(address, session: session, token: token, key: key, timeout: timeout) else {
                throw hostId == nil ? notKnowingToken : unconfirmed
            }
            guard hostId == nil || shown == hostId else { throw otherMachine }
            return Checked(key: key, hostId: shown)
        case .system:
            guard hostId == nil || id == hostId else { throw otherMachine }
            return Checked(key: nil, hostId: id)
        case nil:
            throw unconfirmed
        }
    }

    /// The id of a Host from before it took TLS, which is asked nothing but who it is.
    private static func plainHost(at address: URL, timeout: TimeInterval) async -> String? {
        guard var plain = URLComponents(url: address, resolvingAgainstBaseURL: false) else { return nil }
        plain.scheme = "ws"
        guard let url = plain.url else { return nil }
        return try? await health(url, session: .shared, timeout: timeout)
    }

    /// Why a Host that takes no TLS could not be asked at `address`, when that is what answers there.
    public static func outdated(at address: URL, after error: URLError, timeout: TimeInterval) async -> HostErrorBody? {
        guard address.scheme == "wss", error.code == .secureConnectionFailed || error.code == .networkConnectionLost else { return nil }
        return await plainHost(at: address, timeout: timeout) == nil ? nil : outdated
    }

    /// A session held to what `check` found at `address`.
    public static func session(_ checked: Checked, at address: URL) -> URLSession {
        let pins = HostPins()
        pins.set(checked.key, at: address)
        return URLSession(configuration: .ephemeral, delegate: pins, delegateQueue: nil)
    }

    /// Takes any certificate: for an invitation, whose contents only its link opens, before this
    /// device has anything to know its host by.
    public static func unchecked() -> URLSession {
        URLSession(configuration: .ephemeral, delegate: AnyHost(), delegateQueue: nil)
    }

    static func http(_ address: URL, path: String) -> URL? {
        guard var parts = URLComponents(url: address, resolvingAgainstBaseURL: false) else { return nil }
        parts.scheme = parts.scheme == "wss" ? "https" : "http"
        parts.path = path
        parts.query = nil
        return parts.url
    }

    private static func health(_ address: URL, session: URLSession, timeout: TimeInterval) async throws -> String? {
        guard let url = http(address, path: "/healthz") else { throw URLError(.badURL) }
        let (data, _) = try await session.data(for: URLRequest(url: url, timeoutInterval: timeout))
        struct Health: Decodable { var id: String }
        guard let health = try? JSONDecoder().decode(Health.self, from: data) else { throw otherMachine }
        return health.id
    }

    private static func prove(_ address: URL, session: URLSession, token: String, key: Data, timeout: TimeInterval) async throws -> String? {
        guard let url = http(address, path: "/v2/prove") else { throw URLError(.badURL) }
        let nonce = InviteSeal.base64url(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["nonce": nonce, "token": tokenId(token)])
        let (data, _) = try await session.data(for: request)
        struct Shown: Decodable { var hostId: String; var proof: String }
        guard let shown = try? JSONDecoder().decode(Shown.self, from: data),
              proves(shown.proof, token: token, hostId: shown.hostId, nonce: nonce, key: key) else { return nil }
        return shown.hostId
    }

    private static func digest(_ text: String) -> String { SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined() }

    static func tokenId(_ token: String) -> String { digest("orzen-token-id/1\n\(digest(token))") }

    /// Bound to the TLS key, so that one passing it on from a connection of its own proves nothing.
    static func proves(_ proof: String, token: String, hostId: String, nonce: String, key: Data) -> Bool {
        guard let code = InviteSeal.data(base64url: proof) else { return false }
        return HMAC<SHA256>.isValidAuthenticationCode(code, authenticating: Data("orzen-token/1\n\(hostId)\n\(nonce)\n\(InviteSeal.base64url(key))".utf8),
                                                      using: SymmetricKey(data: Data(digest(token).utf8)))
    }

    /// The machine a certificate is of, by one of the owner's keys; nil when it proves nothing.
    static func provenHost(_ certificate: Data, key: Data, owners: [String]) -> String? {
        guard let proof = proof(in: certificate) else { return nil }
        for owner in withHandovers(owners.compactMap(InviteSeal.data(base64url:)), proof.handovers) {
            guard signed(proof.certificate.payload, proof.certificate.signature, by: owner),
                  let body = try? JSONDecoder().decode(Body.self, from: Data(proof.certificate.payload.utf8)), body.kind == nil else { continue }
            return InviteSeal.data(base64url: body.key).map { signed("orzen-tls/1\n\(body.hostId)\n\(InviteSeal.base64url(key))", proof.signature, by: $0) } == true ? body.hostId : nil
        }
        return nil
    }

    static func key(of certificate: SecCertificate) -> Data? {
        SecCertificateCopyKey(certificate).flatMap { SecKeyCopyExternalRepresentation($0, nil) as Data? }
    }

    private struct Proof: Decodable {
        struct Signed: Decodable { var payload: String; var signature: String }
        struct Handover: Decodable { var payload: String; var signature: String; var countersignature: String }
        var certificate: Signed
        var handovers: [Handover]
        var signature: String
    }

    /// `kind` is a device's certificate, which is no machine's.
    private struct Body: Decodable { var hostId: String; var key: String; var kind: String? }

    /// Both keys signed a handover, so with either of the owner's the other is.
    private static func withHandovers(_ owners: [Data], _ handovers: [Proof.Handover]) -> [Data] {
        struct Pair: Decodable { var from: String; var to: String }
        var keys = owners
        var grew = true
        while grew {
            grew = false
            for handover in handovers.prefix(32) {
                guard let pair = try? JSONDecoder().decode(Pair.self, from: Data(handover.payload.utf8)),
                      let from = InviteSeal.data(base64url: pair.from), let to = InviteSeal.data(base64url: pair.to), keys.contains(from) != keys.contains(to),
                      signed(handover.payload, handover.signature, by: from), signed(handover.payload, handover.countersignature, by: to) else { continue }
                keys.append(keys.contains(from) ? to : from)
                grew = true
            }
        }
        return keys
    }

    private static func signed(_ text: String, _ signature: String, by key: Data) -> Bool {
        guard let signature = InviteSeal.data(base64url: signature), let key = try? Curve25519.Signing.PublicKey(rawRepresentation: key) else { return false }
        return key.isValidSignature(signature, for: Data(text.utf8))
    }

    /// 2.25.258874103912735894627401859303782164529 as a certificate writes it.
    private static let identifier = Data([
        0x06, 0x14, 0x69, 0x83, 0x85, 0xC1, 0xAB, 0xAF, 0xE6, 0xEC, 0xE8, 0x90, 0x87, 0xD6, 0x95, 0x84, 0xD5, 0xA4, 0xBA, 0xAC, 0xD0, 0x31
    ])

    /// Found by its identifier alone: what it says is worth only what its signatures are.
    private static func proof(in certificate: Data) -> Proof? {
        guard let id = certificate.range(of: identifier) else { return nil }
        var rest = certificate[id.upperBound...]
        guard rest.popFirst() == 0x04, let first = rest.popFirst() else { return nil }
        var length = Int(first)
        if first & 0x80 != 0 {
            let size = Int(first & 0x7F)
            guard size <= 3, rest.count >= size else { return nil }
            length = rest.prefix(size).reduce(0) { $0 << 8 | Int($1) }
            rest = rest.dropFirst(size)
        }
        guard rest.count >= length else { return nil }
        return try? JSONDecoder().decode(Proof.self, from: Data(rest.prefix(length)))
    }
}

/// Takes any certificate and tells whose it is. Nothing secret goes over a connection of its
/// session, which ends with the check. All its connections are held to the first one's key.
private final class Caller: NSObject, URLSessionDelegate, @unchecked Sendable {
    enum Found {
        case proven(Data, hostId: String)
        case unknown(Data)
        case system
    }

    private let owners: [String]
    private let lock = NSLock()
    private var first: (key: Data, found: Found)?

    init(owners: [String]) { self.owners = owners }

    var found: Found? { lock.withLock { first?.found } }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
        guard let certificate = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first, let key = HostTrust.key(of: certificate) else {
            return (.cancelAuthenticationChallenge, nil)
        }
        let known = lock.withLock { first?.key }
        if known == nil {
            let found: Found = if let host = HostTrust.provenHost(SecCertificateCopyData(certificate) as Data, key: key, owners: owners) {
                .proven(key, hostId: host)
            } else if SecTrustEvaluateWithError(trust, nil) { .system } else { .unknown(key) }
            lock.withLock { first = first ?? (key, found) }
        }
        guard lock.withLock({ first?.key == key }) else { return (.cancelAuthenticationChallenge, nil) }
        return (.useCredential, URLCredential(trust: trust))
    }
}

/// Each address of an invitation may lead to another machine: none is held to the one before.
private final class AnyHost: NSObject, URLSessionDelegate {
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard let trust = challenge.protectionSpace.serverTrust else { return (.performDefaultHandling, nil) }
        return (.useCredential, URLCredential(trust: trust))
    }
}

/// Holds connections to the TLS key found at each address; one with none is judged by the system,
/// which knows no Host's.
final class HostPins: NSObject, URLSessionDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var keys: [String: Data] = [:]

    func set(_ key: Data?, at address: URL) {
        lock.withLock { keys[Self.place(address.host ?? "", address.port ?? 443)] = key }
    }

    private static func place(_ host: String, _ port: Int) -> String { "\(host.lowercased()):\(port)" }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        let space = challenge.protectionSpace
        guard let trust = space.serverTrust, let key = lock.withLock({ keys[Self.place(space.host, space.port)] }) else { return (.performDefaultHandling, nil) }
        guard let certificate = (SecTrustCopyCertificateChain(trust) as? [SecCertificate])?.first, HostTrust.key(of: certificate) == key else {
            return (.cancelAuthenticationChallenge, nil)
        }
        return (.useCredential, URLCredential(trust: trust))
    }
}
