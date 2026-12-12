import Foundation
import OrZenKit
import Testing

/// 2026-12-12: another Mac's Host, its OrZen still on 0.1, was “updated” to the version it had,
/// told as 已更新到 …, and stayed on the list for good.
@Test func anUpdateToTheSameCommitBroughtNothing() throws {
    func outcome(_ to: String, _ result: String = "committed") throws -> UpdateOutcome {
        let text = #"{"id":"u","from":"20261201-101500-01dc0de1","to":"\#(to)","result":"\#(result)","hot":true,"at":"2026-12-12T03:00:00.000Z"}"#
        return try JSONDecoder().decode(UpdateOutcome.self, from: Data(text.utf8))
    }
    #expect(try outcome("20261212-110000-01dc0de1").broughtNothing)
    #expect(try !outcome("20261212-110000-feedbee1").broughtNothing)
    #expect(try !outcome("20261212-110000-01dc0de1", "rolled-back").broughtNothing)
}
