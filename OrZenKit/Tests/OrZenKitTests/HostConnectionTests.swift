import Darwin
import Foundation
import Testing
@testable import OrZenKit

@MainActor
struct HostConnectionTests {
    /// Trying a machine's routes before it is added, called off: it ends at once, not when the route
    /// gives up (audit 2026-11-28, 合 54).
    @Test func aConnectionTriedOnceEndsWhenCalledOff() async throws {
        let port = try silentListener()
        let connection = HostConnection(routes: [URL(string: "ws://127.0.0.1:\(port)/v2/socket")!], clientName: "测试", token: { "t" })
        let started = ContinuousClock.now
        let attempt = Task { try await connection.connectOnce() }
        try await Task.sleep(for: .milliseconds(200))
        attempt.cancel()
        await #expect(throws: HostErrorBody.self) { try await attempt.value }
        #expect(ContinuousClock.now - started < .seconds(2), "没有等到这条地址超时")
    }

    /// A port that takes connections and never answers them: the system completes them in its
    /// backlog, nothing reads.
    private func silentListener() throws -> UInt16 {
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, length) == 0 && listen(listener, 4) == 0 && getsockname(listener, $0, &length) == 0 }
        }
        guard listener >= 0, bound else { throw POSIXError(.EADDRNOTAVAIL) }
        return UInt16(bigEndian: address.sin_port)
    }
}
