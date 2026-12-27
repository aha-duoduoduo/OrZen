import CryptoKit
import Foundation
import Testing
@testable import OrZenKit

/// The Host's sealing and the phone's opening are two programs' halves of one format: a change on
/// one side alone leaves every notification without its text, and nothing says why.
struct PushSealTests {
    private struct Sample: Decodable {
        struct Sealed: Decodable { var bound: [String]; var sealed: String }
        var root: String, host: String, key: String
        var notice: Sealed, live: Sealed
    }

    @Test func opensWhatTheHostSealsBesideItsOwnRequestAlone() throws {
        let sample = try JSONDecoder().decode(Sample.self, from: Data(contentsOf: ProtocolFixtureTests.fixtures.appendingPathComponent("push-seal.json")))
        let root = Data(stride(from: 0, to: sample.root.count, by: 2).map { offset in
            UInt8(sample.root.dropFirst(offset).prefix(2), radix: 16)!
        })
        #expect(PushSeal.key(root: root, host: sample.host).withUnsafeBytes { $0.map { String(format: "%02x", $0) }.joined() } == sample.key)

        let route = NotificationRoute(hostId: sample.host, conversationId: "id-3", kind: "request.opened", requestId: "id-4")
        #expect(PushSeal.notice(sample.notice.sealed, root: root, route: route) == .init(title: "写一份报告", subtitle: "聊天 · test-mac", body: "需要你的确认\nWrite"))
        var other = route
        other.requestId = "id-9"
        #expect(PushSeal.notice(sample.notice.sealed, root: root, route: other) == nil)
        #expect(PushSeal.notice(sample.notice.sealed, root: Data(repeating: 1, count: 32), route: route) == nil)

        let item = PushSeal.item(sample.live.sealed, root: root, host: sample.host, id: "id-3", request: ("id-4", "id-5", "permission", ["allow", "deny"]))
        #expect(item?.title == "OrZen" && item?.agents == ["claude", "claude", "codex"] && item?.from == "写一份报告" && item?.detail == "Write")
        #expect(PushSeal.item(sample.live.sealed, root: root, host: sample.host, id: "id-3", request: ("id-4", "id-5", "permission", ["allow", "allowForSession", "deny"])) == nil)
    }
}
