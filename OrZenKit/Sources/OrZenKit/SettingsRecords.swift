import Foundation

// What the settings window reads from a Host: its extensions and their settings, the devices
// paired with it, and how much was used.

public struct ExtensionInfo: Codable, Sendable, Equatable, Identifiable {
    public var name: String
    public var description: String?
    public var source: String
    public var enabled: Bool
    public var loaded: Bool
    public var error: String?
    public var settings: [SettingSpec]
    public var id: String { name }
}

/// One setting an extension declares; the app draws it by its type. A `secret` is never sent
/// back, so it has no value.
public struct SettingSpec: Codable, Sendable, Equatable, Hashable, Identifiable {
    public struct Choice: Codable, Sendable, Equatable, Hashable {
        public var value: String
        public var label: String
    }
    public var key: String
    public var label: String
    public var description: String?
    public var type: String
    public var `default`: JSONValue?
    public var value: JSONValue?
    public var choices: [Choice]?
    public var id: String { key }
}

public struct ExtensionsList: Codable, Sendable { public var extensions: [ExtensionInfo] }

public struct DeviceInfo: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var platform: String?
    public var createdAt: String
    public var lastSeenAt: String?
}

public struct DevicesList: Codable, Sendable { public var devices: [DeviceInfo] }

/// Usage on one machine (`usage.summary`), from the ledger each ended turn adds to: totals, each day, each model and agent.
public struct UsageSummary: Codable, Sendable, Equatable {
    public struct Row: Codable, Sendable, Equatable {
        public var model: String?
        /// For a model: its name in the agent's list when last used, for when the list no longer has it.
        public var name: String? = nil
        /// For a model: the agents that ran it.
        public var agents: [String]?
        public var agent: String?
        public var tokens: Double
        /// Not cached.
        public var inputTokens: Double?
        public var outputTokens: Double?
        public var cacheReadTokens: Double?
        public var cacheWriteTokens: Double?
        public var costUSD: Double
        public var requests: Double?
        public var turns: Int
        public var share: Double?

        /// The part of what the model read that came from its cache.
        public var cacheHit: Double? {
            let read = cacheReadTokens ?? 0
            let all = (inputTokens ?? 0) + read + (cacheWriteTokens ?? 0)
            return all > 0 ? read / all : nil
        }
    }

    public struct Day: Codable, Sendable, Equatable {
        /// `2026-10-30` in the time zone asked for.
        public var date: String
        public var tokens: Double
        public var requests: Double?
    }

    public struct Peak: Codable, Sendable, Equatable {
        public var date: String
        public var tokens: Double
    }

    public var totals: Row
    public var activeDays: Int
    public var streak: Int
    public var peakDay: Peak?
    /// Days with usage, oldest first.
    public var days: [Day]?
    public var models: [Row]
    public var agents: [Row]
}

/// A conversation's part of a model's usage (`usage.conversations`).
public struct UsageConversation: Codable, Sendable, Equatable {
    public var conversationId: String
    public var title: String
    public var agent: String
    public var tokens: Double
    public var turns: Int
}

public struct UsageConversations: Codable, Sendable, Equatable {
    public var rows: [UsageConversation]
    public var total: Int
}

extension UsageSummary {
    /// Several machines' usage as one: each Host knows only its own, and an app reaches them all.
    /// `calendar` tells the days in a row, in the time zone the summaries were asked for.
    public static func merged(_ summaries: [UsageSummary], today: Date = .now, calendar: Calendar = .current) -> UsageSummary? {
        guard var totals = summaries.first?.totals else { return nil }
        for summary in summaries.dropFirst() { totals = totals.adding(summary.totals) }
        var days: [String: Day] = [:]
        for day in summaries.flatMap({ $0.days ?? [] }) {
            days[day.date] = Day(date: day.date, tokens: (days[day.date]?.tokens ?? 0) + day.tokens,
                                 requests: (days[day.date]?.requests ?? 0) + (day.requests ?? 0))
        }
        let sorted = days.values.sorted { $0.date < $1.date }
        let peak = sorted.max { $0.tokens < $1.tokens }
        func grouped(_ rows: [Row], by key: (Row) -> String) -> [Row] {
            var merged: [String: Row] = [:]
            for row in rows { merged[key(row)] = merged[key(row)]?.adding(row) ?? row }
            return merged.values.sorted { $0.tokens > $1.tokens }.map { row in
                var row = row
                row.agents = row.agents.map { Array(Set($0)).sorted() }
                row.share = totals.tokens > 0 ? row.tokens / totals.tokens : 0
                return row
            }
        }
        return UsageSummary(
            totals: totals, activeDays: sorted.count, streak: UsageCalendar.streak(Set(days.keys), today: today, calendar: calendar),
            peakDay: peak.map { Peak(date: $0.date, tokens: $0.tokens) }, days: sorted,
            models: grouped(summaries.flatMap(\.models)) { $0.model ?? "" },
            agents: grouped(summaries.flatMap(\.agents)) { $0.agent ?? "" }
        )
    }
}

extension UsageSummary.Row {
    fileprivate func adding(_ other: UsageSummary.Row) -> UsageSummary.Row {
        var sum = self
        sum.tokens += other.tokens
        sum.inputTokens = (inputTokens ?? 0) + (other.inputTokens ?? 0)
        sum.outputTokens = (outputTokens ?? 0) + (other.outputTokens ?? 0)
        sum.cacheReadTokens = (cacheReadTokens ?? 0) + (other.cacheReadTokens ?? 0)
        sum.cacheWriteTokens = (cacheWriteTokens ?? 0) + (other.cacheWriteTokens ?? 0)
        sum.costUSD += other.costUSD
        sum.requests = (requests ?? 0) + (other.requests ?? 0)
        sum.turns += other.turns
        sum.agents = agents.map { $0 + (other.agents ?? []) } ?? other.agents
        sum.name = name ?? other.name
        return sum
    }
}
