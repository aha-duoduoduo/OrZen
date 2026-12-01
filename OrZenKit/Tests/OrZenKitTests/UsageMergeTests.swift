import Foundation
import Testing
@testable import OrZenKit

struct UsageMergeTests {
    private func row(model: String? = nil, agent: String? = nil, agents: [String]? = nil, tokens: Double) -> UsageSummary.Row {
        UsageSummary.Row(model: model, agents: agents, agent: agent, tokens: tokens, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0,
                         cacheWriteTokens: 0, costUSD: tokens / 100, requests: 1, turns: 1, share: nil)
    }

    private func summary(_ days: [(String, Double)], model: String, agent: String) -> UsageSummary {
        let tokens = days.reduce(0) { $0 + $1.1 }
        return UsageSummary(
            totals: row(tokens: tokens), activeDays: days.count, streak: 0, peakDay: nil,
            days: days.map { UsageSummary.Day(date: $0.0, tokens: $0.1, requests: 1) },
            models: [row(model: model, agents: [agent], tokens: tokens)], agents: [row(agent: agent, tokens: tokens)]
        )
    }

    @Test func machinesAddUpByDayModelAndAgent() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let today = try #require(ISO8601DateFormatter().date(from: "2026-11-02T12:00:00Z"))
        let merged = try #require(UsageSummary.merged([
            summary([("2026-11-01", 100), ("2026-11-02", 50)], model: "gpt", agent: "codex"),
            summary([("2026-11-02", 25), ("2026-10-20", 500)], model: "gpt", agent: "pi"),
            summary([("2026-11-01", 25)], model: "opus", agent: "claude-code")
        ], today: today, calendar: calendar))
        #expect(merged.totals.tokens == 700)
        #expect(merged.totals.requests == 3)
        #expect(merged.days?.map(\.date) == ["2026-10-20", "2026-11-01", "2026-11-02"])
        #expect(merged.days?.last?.tokens == 75)
        #expect(merged.peakDay?.date == "2026-10-20")
        #expect(merged.activeDays == 3)
        #expect(merged.streak == 2)
        #expect(merged.models.map(\.model) == ["gpt", "opus"])
        #expect(merged.models.first?.tokens == 675)
        #expect(merged.models.first?.agents == ["codex", "pi"])
        #expect(merged.models.first?.share == 675.0 / 700)
        #expect(merged.agents.first?.agent == "pi")
    }

}
