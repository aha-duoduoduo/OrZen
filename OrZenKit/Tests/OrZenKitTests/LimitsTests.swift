import Foundation
import Testing
@testable import OrZenKit

@Suite struct LimitsTests {
    private func entry(_ agent: String, account: String? = nil, plan: String = "plus", used: Double, resets: String, checked: String) -> LimitsEntry {
        LimitsEntry(agent: agent, limits: AgentLimits(account: account.map { LimitsAccount(id: $0, label: $0) }, plan: plan, windows: [
            LimitWindow(id: "primary", label: "5 小时", usedPercent: used, resetsAt: resets, windowMinutes: 300)
        ], checkedAt: checked))
    }

    @Test func machinesOnOneAccountShowOnceWithTheLatest() {
        let merged = LimitsEntry.perAccount([
            entry("codex", used: 10, resets: "2026-10-31T17:30:17Z", checked: "2026-10-31T14:00:00Z"),
            entry("codex", used: 12, resets: "2026-10-31T17:30:17Z", checked: "2026-10-31T14:01:00Z"),
            entry("codex", used: 11, resets: "2026-10-31T17:30:17Z", checked: "2026-10-31T14:00:30Z")
        ])
        #expect(merged.count == 1)
        #expect(merged.first?.limits?.windows?.first?.usedPercent == 12)
    }

    @Test func anAccountIsOneWhateverItsMachinesLastSaw() {
        let merged = LimitsEntry.perAccount([
            entry("codex", account: "a", used: 10, resets: "2026-10-31T17:30:17Z", checked: "2026-10-31T14:00:00Z"),
            entry("codex", account: "a", used: 90, resets: "2026-10-31T12:00:00Z", checked: "2026-10-31T09:00:00Z"),
            entry("codex", account: "b", used: 10, resets: "2026-10-31T17:30:17Z", checked: "2026-10-31T14:00:00Z")
        ])
        #expect(merged.count == 2)
        #expect(merged.first { $0.limits?.account?.id == "a" }?.limits?.windows?.first?.usedPercent == 10)
    }

    @Test func anotherAccountAndAnotherAgentStayApart() {
        let merged = LimitsEntry.perAccount([
            entry("codex", used: 10, resets: "2026-10-31T17:30:17Z", checked: "2026-10-31T14:00:00Z"),
            entry("codex", used: 50, resets: "2026-10-31T18:00:00Z", checked: "2026-10-31T14:00:00Z"),
            entry("claude-code", plan: "max", used: 26, resets: "2026-11-04T22:00:00Z", checked: "2026-10-31T14:00:00Z")
        ])
        #expect(merged.count == 3)
        #expect(merged.first?.agent == "claude-code")
    }

    /// As the Host reads Claude on 2026-11-11: a full reset and two of Fable's, each its own, named
    /// as the Host names them.
    @Test func eachResetIsItsOwnAndSaysWhatItFillsUp() throws {
        let json = """
        {"plan":"max","windows":[
          {"id":"seven_day","label":"每周","usedPercent":51,"resetsAt":"2026-11-11T21:59:59Z","windowMinutes":10080},
          {"id":"model:fable","label":"Fable 每周","usedPercent":0,"resetsAt":"2026-11-11T22:00:00Z","windowMinutes":10080,"model":"Fable"}],
         "credits":null,"resetsQuery":{"checkedAt":null},
         "resets":[{"id":"full","label":"全量重置","count":1,"clears":["seven_day","model:fable"],"expiresAt":"2026-12-10T22:00:00Z"},
                   {"id":"a","label":"Fable 重置","count":1,"clears":["model:fable"],"expiresAt":"2027-03-09T07:59:00Z"},
                   {"id":"b","label":"Fable 重置","count":2,"clears":["model:fable"],"expiresAt":"2027-03-09T07:59:00Z"}],
         "checkedAt":"2026-11-11T05:01:03Z"}
        """
        let limits = try JSONDecoder().decode(AgentLimits.self, from: Data(json.utf8))
        #expect(limits.resetCount == 4)
        #expect(limits.resets?.map(\.label) == ["全量重置", "Fable 重置", "Fable 重置"])
        #expect(limits.restores(try #require(limits.resets?.last)).hasPrefix("Fable"))
        #expect(limits.resetsQuery != nil && limits.resetsQuery?.checkedAt == nil)
        #expect(limits.resets?.last?.expiry.contains("2") == true)
    }

    /// The rings and the quick views: the account's 5 hours and week; with no 5 hours (Claude's
    /// plan now), Fable's week inside the account's.
    @Test func atAGlanceAModelsWindowStandsInForAMissingShortOne() {
        let week = LimitWindow(id: "seven_day", label: "每周", usedPercent: 41, windowMinutes: 10080)
        let fable = LimitWindow(id: "model:fable", label: "Fable 每周", usedPercent: 0, windowMinutes: 10080, model: "Fable")
        let hours = LimitWindow(id: "five_hour", label: "5 小时", usedPercent: 10, windowMinutes: 300)
        #expect(LimitWindow.glance([week, fable]).map(\.id) == ["model:fable", "seven_day"])
        #expect(LimitWindow.glance([fable, week, hours]).map(\.id) == ["five_hour", "seven_day"])
        #expect(LimitWindow.glance([week]).map(\.id) == ["seven_day"])
        // OpenCode Go: 5 hours and the week, as the others; its month only in the details.
        let month = LimitWindow(id: "monthly", label: "每月", usedPercent: 50, windowMinutes: 43200)
        #expect(LimitWindow.glance([month, week, hours]).map(\.id) == ["five_hour", "seven_day"])
    }
}
