import Darwin
import Foundation
import Testing
@testable import OrZenKit

@MainActor
struct HostConnectionTests {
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

    /// A machine whose processor is taken answers `hello` in seconds (4 to 20 measured, 2026-12-10):
    /// it is waited for, not shown as failed. With 3 seconds the Mac and the phone lost it.
    @Test func aBusyMachineIsWaitedFor() async throws {
        let host = try FakeHost(helloDelay: 5)
        let (connection, states) = connect(host)
        try await until(seconds: 12) { connection.state == .connected }
        #expect(!states.value.contains { $0.isFailure })
        connection.disconnect()
    }

    @Test func aRestartShowsNoFailure() async throws {
        let host = try FakeHost()
        let (connection, states) = connect(host)
        try await until(seconds: 5) { connection.state == .connected }
        host.restart(for: 4)
        try await until(seconds: 2) { connection.state != .connected }
        try await until(seconds: 15) { connection.state == .connected }
        #expect(!states.value.contains { $0.isFailure })
        connection.disconnect()
    }

    /// A permission allowed on the lock screen reached the Host, and the phone, moving to a better
    /// route it found on waking, said it had not (2026-12-22).
    @Test func aBetterRouteWaitsForWhatIsUnderWay() async throws {
        let better = try FakeHost(), used = try FakeHost(replyDelay: 2)
        better.restart(for: 1)
        let connection = HostConnection(routes: [better.route, used.route], clientName: "测试", token: { "t" })
        connection.hostId = FakeHost.id
        connection.connect()
        try await until(seconds: 10) { connection.state == .connected }
        #expect(connection.url == used.route)
        try await Task.sleep(for: .seconds(1))
        connection.recheck()
        try await connection.send("request.respond")
        try await until(seconds: 10) { connection.url == better.route && connection.state == .connected }
        connection.disconnect()
    }

    private final class States { var value: [ConnectionState] = [] }

    private func connect(_ host: FakeHost) -> (HostConnection, States) {
        let connection = HostConnection(routes: [host.route], clientName: "测试", token: { "t" })
        connection.hostId = FakeHost.id
        let states = States()
        connection.onState = { states.value.append($0) }
        connection.connect()
        return (connection, states)
    }

    private func until(seconds: Double, _ done: () -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(seconds)
        while !done() {
            guard ContinuousClock.now < end else { throw CancellationError() }
            try await Task.sleep(for: .milliseconds(100))
        }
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

private extension ConnectionState {
    var isFailure: Bool { if case .failed = self { true } else { false } }
}
