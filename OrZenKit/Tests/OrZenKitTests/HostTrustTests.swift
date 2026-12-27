import CryptoKit
import Foundation
import Network
import Security
import Testing
@testable import OrZenKit

/// Takes TLS with a key and certificate of its own and hands what comes on to a `FakeHost`, as a
/// Host's own port does; or passes on what another one's says, as someone between would.
private final class TLSFront: @unchecked Sendable {
    let key: Data
    private(set) var port: UInt16 = 0
    var route: URL { URL(string: "wss://127.0.0.1:\(port)/v2/socket")! }
    private let listener: NWListener
    private let queue = DispatchQueue(label: "tls-front")

    init(to host: UInt16, tls outward: Bool = false) async throws {
        let made = P256.Signing.PrivateKey()
        key = made.publicKey.x963Representation
        let options = NWProtocolTLS.Options()
        sec_protocol_options_set_local_identity(options.securityProtocolOptions, sec_identity_create(try Self.identity(made))!)
        listener = try NWListener(using: NWParameters(tls: options), on: .any)
        listener.newConnectionHandler = { [queue] inside in
            let trusting = NWProtocolTLS.Options()
            sec_protocol_options_set_verify_block(trusting.securityProtocolOptions, { _, _, done in done(true) }, queue)
            let outside = NWConnection(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: host)!, using: outward ? NWParameters(tls: trusting) : .tcp)
            inside.start(queue: queue)
            outside.start(queue: queue)
            Self.pass(inside, to: outside)
            Self.pass(outside, to: inside)
        }
        await withCheckedContinuation { (ready: CheckedContinuation<Void, Never>) in
            listener.stateUpdateHandler = { if case .ready = $0 { ready.resume() } }
            listener.start(queue: queue)
        }
        listener.stateUpdateHandler = nil
        port = listener.port!.rawValue
    }

    deinit { listener.cancel() }

    private static func pass(_ from: NWConnection, to: NWConnection) {
        from.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, done, error in
            if let data { to.send(content: data, completion: .contentProcessed { _ in }) }
            if done || error != nil { return to.send(content: nil, contentContext: .finalMessage, completion: .contentProcessed { _ in to.cancel() }) }
            pass(from, to: to)
        }
    }

    /// Self-signed, carrying no proof: as a Host not among the owner's yet.
    private static func identity(_ key: P256.Signing.PrivateKey) throws -> SecIdentity {
        func tlv(_ tag: UInt8, _ parts: Data...) -> Data {
            let content = parts.reduce(Data(), +)
            let size: [UInt8] = content.count < 128 ? [UInt8(content.count)] : content.count < 256 ? [0x81, UInt8(content.count)] : [0x82, UInt8(content.count >> 8), UInt8(content.count & 0xFF)]
            return Data([tag] + size) + content
        }
        let algorithm = tlv(0x30, Data([0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02]))
        let name = tlv(0x30, tlv(0x31, tlv(0x30, Data([0x06, 0x03, 0x55, 0x04, 0x03]), tlv(0x0C, Data("test".utf8)))))
        let dates = tlv(0x30, tlv(0x17, Data("200101000000Z".utf8)), tlv(0x18, Data("99991231235959Z".utf8)))
        let body = tlv(0x30, tlv(0xA0, tlv(0x02, Data([2]))), tlv(0x02, Data([1])), algorithm, name, dates, name, key.publicKey.derRepresentation)
        let certificate = tlv(0x30, body, algorithm, tlv(0x03, Data([0]), try key.signature(for: body).derRepresentation))
        let attributes = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClass: kSecAttrKeyClassPrivate] as CFDictionary
        return SecIdentityCreate(nil, SecCertificateCreateWithData(nil, certificate as CFData)!, SecKeyCreateWithData(key.x963Representation as CFData, attributes, nil)!)!
    }
}

private struct Sample: Decodable {
    struct Token: Decodable { var token: String; var nonce: String; var id: String; var proof: String }
    var owner: String
    var formerOwner: String
    var hostId: String
    var certificate: Data
    var handedOver: Data
    var unenrolled: Data
    var token: Token
}

@Suite(.serialized) struct HostTrustTests {
    @Test func `A certificate as the Host writes it names its machine to the owner's devices alone`() throws {
        let sample = try JSONDecoder().decode(Sample.self, from: Data(contentsOf: ProtocolFixtureTests.fixtures.appendingPathComponent("host-tls.json")))
        func host(_ data: Data, _ owners: [String]) throws -> String? {
            let certificate = try #require(SecCertificateCreateWithData(nil, data as CFData))
            return HostTrust.provenHost(data, key: try #require(HostTrust.key(of: certificate)), owners: owners)
        }
        #expect(try host(sample.certificate, [sample.owner]) == sample.hostId)
        #expect(try host(sample.certificate, [sample.formerOwner]) == nil)
        #expect(try host(sample.handedOver, [sample.formerOwner]) == sample.hostId)
        #expect(try host(sample.handedOver, [sample.owner]) == sample.hostId)
        #expect(try host(sample.unenrolled, [sample.owner]) == nil)
        // Someone else's key under the same proof.
        #expect(HostTrust.provenHost(sample.certificate, key: P256.Signing.PrivateKey().publicKey.x963Representation, owners: [sample.owner]) == nil)

        let key = try #require(SecCertificateCreateWithData(nil, sample.unenrolled as CFData).flatMap(HostTrust.key))
        let token = sample.token
        #expect(HostTrust.tokenId(token.token) == token.id)
        #expect(HostTrust.proves(token.proof, token: token.token, hostId: sample.hostId, nonce: token.nonce, key: key))
        #expect(!HostTrust.proves(token.proof, token: "another", hostId: sample.hostId, nonce: token.nonce, key: key))
    }

    /// On a public network anyone may answer at the machine's address: the token goes to none of
    /// them, not even to one that passes on what the real one says.
    @Test(.timeLimit(.minutes(1))) @MainActor func `The token goes only to a Host that shows it knows it over its own connection`() async throws {
        let host = try FakeHost()
        let own = try await TLSFront(to: host.port)
        host.shows = ("t", own.key)
        let right = HostConnection(routes: [own.route], clientName: "测试", token: { "t" })
        #expect(try await right.connectOnce().host.id == FakeHost.id)
        #expect(host.tokens == ["t"])

        let between = try await TLSFront(to: own.port, tls: true)
        for hostId in [nil, FakeHost.id] {
            let wrong = HostConnection(routes: [between.route], clientName: "测试", token: { "t" })
            wrong.hostId = hostId
            await #expect(throws: HostErrorBody.self) { try await wrong.connectOnce() }
        }
        #expect(host.tokens == ["t"])
    }

    /// Between the check and the connection someone else may take the address over.
    @Test(.timeLimit(.minutes(1))) func `A session held to one key speaks to no other`() async throws {
        let host = try FakeHost()
        let own = try await TLSFront(to: host.port)
        let health = try #require(HostTrust.http(own.route, path: "/healthz"))
        // One that took anything first, which a resumed session would carry over to the next.
        let any = HostTrust.unchecked()
        _ = try await any.data(from: health)
        let right = HostTrust.session(.init(key: own.key, hostId: nil), at: own.route)
        _ = try await right.data(from: health)
        let other = P256.Signing.PrivateKey().publicKey.x963Representation
        for key in [other, nil] {
            let wrong = HostTrust.session(.init(key: key, hostId: nil), at: own.route)
            await #expect(throws: URLError.self) { try await wrong.data(from: health) }
        }
    }

    @Test(.timeLimit(.minutes(1))) @MainActor func `A Host from before it took TLS is told to update`() async throws {
        let host = try FakeHost()
        let route = try #require(URL(string: "wss://127.0.0.1:\(host.port)/v2/socket"))
        do {
            _ = try await HostTrust.check(route, hostId: FakeHost.id, token: "t", timeout: 5)
            Issue.record("一台只会明文的主机通过了核对")
        } catch let error as HostErrorBody {
            #expect(error.code == "version")
        }
        #expect(host.tokens.isEmpty)

        // An address kept from another network leads nowhere, which is told later.
        let connection = HostConnection(routes: [route, URL(string: "wss://127.0.0.1:1/v2/socket")!, URL(string: "wss://nowhere.invalid:1/v2/socket")!], clientName: "测试", token: { "t" })
        connection.hostId = FakeHost.id
        do {
            _ = try await connection.connectOnce()
        } catch let error as HostErrorBody {
            #expect(error.message == HostTrust.outdated.message)
        }
    }

    /// An invitation's addresses may each lead to another machine.
    @Test(.timeLimit(.minutes(1))) func `An invitation is asked for at one address after another`() async throws {
        let host = try FakeHost()
        let session = HostTrust.unchecked()
        for front in [try await TLSFront(to: host.port), try await TLSFront(to: host.port)] {
            _ = try await session.data(from: try #require(HostTrust.http(front.route, path: "/healthz")))
        }
    }
}
