import Foundation
import Testing
@testable import OrZenKit

struct LimitsTests {
    private func entry(_ agent: String, account: String?, label: String? = nil, used: Double, checkedAt: String, resetsAt: String? = "2026-12-20T00:00:00Z") -> LimitsEntry {
        LimitsEntry(
            agent: agent,
            limits: AgentLimits(
                account: account.map { LimitsAccount(id: $0, label: label) },
                plan: account == nil ? nil : "pro",
                windows: [LimitWindow(id: "primary", label: "5小时", usedPercent: used, resetsAt: resetsAt, windowMinutes: 300, model: nil)],
                extraUsage: nil, credits: nil, resets: nil, resetsQuery: nil,
                checkedAt: checkedAt
            )
        )
    }

    @Test func localHostOwnsAccountEvenWhenBorrowedCheckedLater() {
        let mac = HostLimits(host: "Mac", entry: entry("codex", account: "a@x", used: 20, checkedAt: "2026-12-19T01:00:00Z"), borrowed: false, source: "host:mac")
        let hk = HostLimits(host: "HK", entry: entry("codex", account: "a@x", used: 35, checkedAt: "2026-12-19T01:05:00Z"), borrowed: true, source: "host:mac")

        let forward = LimitsEntry.perAccountByHost([mac, hk])
        #expect(forward.count == 1)
        #expect(forward[0].host == "Mac")
        #expect(forward[0].borrowed == false)
        #expect(forward[0].entry.limits?.windows?.first?.usedPercent == 35)

        let reversed = LimitsEntry.perAccountByHost([hk, mac])
        #expect(reversed.count == 1)
        #expect(reversed[0].host == "Mac")
        #expect(reversed[0].borrowed == false)
        #expect(reversed[0].entry.limits?.windows?.first?.usedPercent == 35)
    }

    @Test func borrowedOnlyKeepsFirstMachineStably() {
        let hk = HostLimits(host: "HK", entry: entry("codex", account: "a@x", used: 20, checkedAt: "2026-12-19T01:00:00Z"), borrowed: true, source: "machine:Mac")
        let us = HostLimits(host: "US", entry: entry("codex", account: "a@x", used: 40, checkedAt: "2026-12-19T01:05:00Z"), borrowed: true, source: "machine:Mac")

        let combined = LimitsEntry.perAccountByHost([hk, us])
        #expect(combined.count == 1)
        #expect(combined[0].host == "HK")
        #expect(combined[0].borrowed == true)
        #expect(combined[0].entry.limits?.windows?.first?.usedPercent == 40)
    }

    @Test func accountOrderDoesNotFlipWithCheckedAt() {
        let first = HostLimits(host: "Mac", entry: entry("codex", account: "first@x", used: 10, checkedAt: "2026-12-19T01:10:00Z"), borrowed: false, source: "host:mac")
        let second = HostLimits(host: "Studio", entry: entry("codex", account: "second@x", used: 15, checkedAt: "2026-12-19T01:00:00Z"), borrowed: false, source: "host:studio")

        let combined = LimitsEntry.perAccountByHost([first, second])
        #expect(combined.map { $0.entry.limits?.account?.id } == ["first@x", "second@x"])
    }

    @Test func accountlessLocalAndBorrowedWithDifferentResetsMergeIntoOne() {
        // Antigravity reports no account info; a window reset or different poll time gives two
        // different `resetsAt` timestamps across Mac and a borrowing host. Both must collapse into
        // one row owned by Mac with the freshest reading.
        let mac = HostLimits(
            host: "Mac",
            entry: entry("antigravity", account: nil, used: 1, checkedAt: "2026-12-19T04:14:17Z", resetsAt: "2026-12-19T09:12:58Z"),
            borrowed: false,
            source: "host:mac"
        )
        let hk = HostLimits(
            host: "HK",
            entry: entry("antigravity", account: nil, used: 18, checkedAt: "2026-12-19T04:20:00Z", resetsAt: "2026-12-19T04:10:00Z"),
            borrowed: true,
            source: "host:mac"
        )

        let combined = LimitsEntry.perAccountByHost([mac, hk])
        #expect(combined.count == 1)
        #expect(combined[0].host == "Mac")
        #expect(combined[0].borrowed == false)
        #expect(combined[0].entry.limits?.windows?.first?.usedPercent == 18)
    }

    @Test func accountlessTwoBorrowedFromSameLenderMergeIntoOne() {
        let hk = HostLimits(
            host: "HK",
            entry: entry("antigravity", account: nil, used: 5, checkedAt: "2026-12-19T04:10:00Z", resetsAt: "2026-12-19T09:10:00Z"),
            borrowed: true,
            source: "machine:Mac"
        )
        let us = HostLimits(
            host: "US",
            entry: entry("antigravity", account: nil, used: 9, checkedAt: "2026-12-19T04:15:00Z", resetsAt: "2026-12-19T09:12:58Z"),
            borrowed: true,
            source: "machine:Mac"
        )

        let combined = LimitsEntry.perAccountByHost([hk, us])
        #expect(combined.count == 1)
        #expect(combined[0].host == "HK")
        #expect(combined[0].borrowed == true)
        #expect(combined[0].entry.limits?.windows?.first?.usedPercent == 9)
    }

    @Test func accountlessTwoLocalMachinesStaySeparate() {
        let mac = HostLimits(
            host: "Mac",
            entry: entry("antigravity", account: nil, used: 5, checkedAt: "2026-12-19T04:10:00Z", resetsAt: "2026-12-19T09:10:00Z"),
            borrowed: false,
            source: "host:mac"
        )
        let studio = HostLimits(
            host: "Studio",
            entry: entry("antigravity", account: nil, used: 12, checkedAt: "2026-12-19T04:15:00Z", resetsAt: "2026-12-19T09:10:00Z"),
            borrowed: false,
            source: "host:studio"
        )

        let combined = LimitsEntry.perAccountByHost([mac, studio])
        #expect(combined.count == 2)
        #expect(combined.map(\.host) == ["Mac", "Studio"])
    }

    @Test func sameHashedAccountAcrossLocalAndBorrowedHostsMergesIntoOne() {
        let mac = HostLimits(
            host: "Mac",
            entry: entry("antigravity", account: "sha256-same", used: 10, checkedAt: "2026-12-25T01:00:00Z", resetsAt: "2026-12-25T06:00:00Z"),
            borrowed: false,
            source: "host:mac"
        )
        let studio = HostLimits(
            host: "Studio",
            entry: entry("antigravity", account: "sha256-same", used: 22, checkedAt: "2026-12-25T01:05:00Z", resetsAt: "2026-12-25T06:00:05Z"),
            borrowed: false,
            source: "host:studio"
        )
        let hk = HostLimits(
            host: "HK",
            entry: entry("antigravity", account: "sha256-same", used: 30, checkedAt: "2026-12-25T01:08:00Z", resetsAt: "2026-12-25T06:00:00Z"),
            borrowed: true,
            source: "host:mac"
        )
        let other = HostLimits(
            host: "Linux",
            entry: entry("antigravity", account: "sha256-other", used: 5, checkedAt: "2026-12-25T01:02:00Z"),
            borrowed: false,
            source: "host:linux"
        )

        let combined = LimitsEntry.perAccountByHost([hk, mac, studio, other])
        #expect(combined.count == 2)
        #expect(combined[0].host == "Mac")
        #expect(combined[0].borrowed == false)
        #expect(combined[0].entry.limits?.windows?.first?.usedPercent == 30)
        #expect(combined[0].entry.limits?.account?.label == nil)
        #expect(combined[1].host == "Linux")
        #expect(combined[1].borrowed == false)
    }
}
