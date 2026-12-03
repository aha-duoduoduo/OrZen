import Foundation

// The agents' accounts and how much of each window is left (`limits.get`).

public struct LimitWindow: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var usedPercent: Double
    public var resetsAt: String?
    public var windowMinutes: Int?
    /// The model whose own window this is (Claude's Fable), beside the account's.
    public var model: String?

    /// What is left of the window, in percent: what the app shows, as a battery does.
    public var leftPercent: Double { max(0, min(100, 100 - usedPercent)) }

    /// The window by its length, in the app's language: "5 小时", "每周"; a model's own by the
    /// model's name alone: "Fable".
    public var displayLabel: String {
        if let model { return model }
        return switch windowMinutes {
        case 300: String(localized: "5 小时", bundle: .module)
        case 1440: String(localized: "每天", bundle: .module)
        case 10080: String(localized: "每周", bundle: .module)
        case 43200: String(localized: "每月", bundle: .module)
        default: label
        }
    }

    /// The windows shown at a glance (the rings, the sidebar's popover, the phone's menu), shortest
    /// first: the account's shortest and longest up to a week (OpenCode's weekly, not its monthly),
    /// or, with only one of the account's, a model's own inside it (Claude's Fable when there is no
    /// 5-hour window).
    public static func glance(_ windows: [LimitWindow]) -> [LimitWindow] {
        let account = windows.filter { $0.model == nil }.sorted { ($0.windowMinutes ?? 0) < ($1.windowMinutes ?? 0) }
        let longest = account.last { ($0.windowMinutes ?? 0) <= 10080 } ?? account.last
        if let shortest = account.first, let longest, account.count > 1 { return [shortest, longest] }
        let model = windows.first { $0.model != nil }
        return [model, account.first].compactMap(\.self)
    }
}

/// For an agent whose resets are asked for only on request (Claude's): when they last were.
public struct ResetsQuery: Codable, Sendable, Equatable, Hashable {
    public var checkedAt: String?

    /// When, or that it never was.
    public var when: String {
        checkedAt == nil ? String(localized: "还没有查询", bundle: .module) : TimeText.stamp(checkedAt)
    }
}

/// What the plan let be spent past its windows this month; `limit` nil has no cap.
public struct ExtraUsage: Codable, Sendable, Equatable, Hashable {
    public var used: Double
    public var limit: Double?
    public var currency: String

    public func text(_ amount: Double) -> String { amount.formatted(.currency(code: currency)) }
}

/// Credits to go on with once the windows are used up.
public struct LimitCredits: Codable, Sendable, Equatable, Hashable {
    public var balance: Double?
    public var unlimited: Bool
}

/// A reset the account was given: used, the windows it clears are empty again.
public struct LimitReset: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    /// Its name as the Host words it: "全量重置", "Fable 重置".
    public var label: String?
    public var count: Int
    public var clears: [String]
    public var expiresAt: String?
}

public struct LimitsQueryResult: Codable, Sendable {
    public var limits: AgentLimits?
}

public struct LimitsResetResult: Codable, Sendable {
    /// `reset`, `nothingToReset`, `noCredit` or `alreadyRedeemed`.
    public var outcome: String
    public var limits: AgentLimits?
}

public struct LimitsAccount: Codable, Sendable, Equatable, Hashable {
    public var id: String
    public var label: String?
}

public struct AgentLimits: Codable, Sendable, Equatable, Hashable {
    /// Whose limits these are; a Host older than this does not say.
    public var account: LimitsAccount?
    public var plan: String?
    public var windows: [LimitWindow]?
    public var extraUsage: ExtraUsage?
    public var credits: LimitCredits?
    public var resets: [LimitReset]?
    public var resetsQuery: ResetsQuery?
    public var checkedAt: String?

    /// How many resets there are, of every kind.
    public var resetCount: Int { (resets ?? []).reduce(0) { $0 + max(0, $1.count) } }

    /// What a reset fills up again, by the windows' names: "每周和 Fable 恢复满额".
    public func restores(_ reset: LimitReset) -> String {
        let names = reset.clears.compactMap { id in windows?.first { $0.id == id }?.displayLabel }
        return String(localized: "\(names.joined(separator: String(localized: "和", bundle: .module)))恢复满额", bundle: .module)
    }
}

public struct LimitsEntry: Codable, Sendable, Equatable, Hashable {
    public var agent: String
    public var limits: AgentLimits?
}

extension LimitsEntry {
    /// One entry per account, the latest asked: machines signed in to one account report the same
    /// limits, asked at different moments. A Host that does not say its account counts by its plan
    /// and when its windows reset.
    public static func perAccount(_ entries: [LimitsEntry]) -> [LimitsEntry] {
        var latest: [String: LimitsEntry] = [:]
        for entry in entries {
            let windows = (entry.limits?.windows ?? []).map { "\($0.id) \($0.resetsAt ?? "")" }.sorted()
            let key = entry.limits?.account.map { "\(entry.agent) \($0.id)" } ?? "\(entry.agent) \(entry.limits?.plan ?? "") \(windows)"
            if let kept = latest[key], kept.limits?.checkedAt ?? "" >= entry.limits?.checkedAt ?? "" { continue }
            latest[key] = entry
        }
        return latest.values.sorted { ($0.agent, $0.limits?.checkedAt ?? "") < ($1.agent, $1.limits?.checkedAt ?? "") }
    }
}

public struct LimitsResult: Codable, Sendable { public var agents: [LimitsEntry] }

extension LimitReset {
    /// When it runs out, and how many it is when more than one: "12月11日 06:00 到期 · 2 次".
    public var expiry: String {
        var parts: [String] = []
        if let date = TimeText.reset(expiresAt) { parts.append(String(localized: "\(date) 到期", bundle: .module)) }
        if count > 1 { parts.append(String(localized: "limits.times", defaultValue: "\(count) 次", bundle: .module)) }
        return parts.joined(separator: " · ")
    }
}

extension LimitsResetResult {
    /// What to say when a reset did not reset; nothing when it did, the limits showing it.
    public static func notice(_ outcome: String) -> String? {
        switch outcome {
        case "reset": nil
        case "nothingToReset": String(localized: "现在没有可以重置的额度，这次没有用掉重置。", bundle: .module)
        case "alreadyRedeemed": String(localized: "这次重置已经用过了。", bundle: .module)
        default: String(localized: "没有可用的重置了。", bundle: .module)
        }
    }
}

extension LimitCredits {
    public var text: String {
        unlimited ? String(localized: "不限", bundle: .module) : balance.map { $0.formatted(.number.precision(.fractionLength(0))) } ?? "—"
    }
}

/// Which agents' usage rings show, and in what order: the Mac's sidebar foot and the phone's menu
/// alike, set once in either app's settings. Kept by every machine's Host as a shared setting
/// (`limitsDisplay`); the latest one set counts. Agents not in `order` follow in their own order.
public struct LimitsDisplay: Codable, Sendable, Equatable {
    public var order: [String]
    public var hidden: [String]
    /// When it was set, ISO 8601: the newest of the machines' copies wins.
    public var at: String

    public init(order: [String] = [], hidden: [String] = [], at: String = "") {
        self.order = order
        self.hidden = hidden
        self.at = at
    }

    public func shows(_ agent: String) -> Bool { !hidden.contains(agent) }

    /// The agents in the chosen order, those not placed yet after them as they came.
    public func arranged(_ agents: [String]) -> [String] {
        let place = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        return agents.enumerated().sorted { (place[$0.element] ?? order.count + $0.offset, $0.offset) < (place[$1.element] ?? order.count + $1.offset, $1.offset) }
            .map(\.element)
    }
}
