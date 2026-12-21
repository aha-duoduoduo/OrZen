import Foundation

public struct LimitWindow: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var label: String
    public var usedPercent: Double
    public var resetsAt: String?
    public var windowMinutes: Int?
    public var model: String?

    public var leftPercent: Double { max(0, min(100, 100 - usedPercent)) }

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

public struct ExtraUsage: Codable, Sendable, Equatable, Hashable {
    public var used: Double
    public var limit: Double?
    public var currency: String

    public func text(_ amount: Double) -> String { amount.formatted(.currency(code: currency)) }
}

public struct LimitCredits: Codable, Sendable, Equatable, Hashable {
    public var balance: Double?
    public var unlimited: Bool
}

public struct LimitReset: Codable, Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var label: String?
    public var count: Int
    public var clears: [String]
    public var expiresAt: String?
}

public struct LimitsQueryResult: Codable, Sendable {
    public var limits: AgentLimits?
}

public struct LimitsResetResult: Codable, Sendable {
    public var outcome: String
    public var limits: AgentLimits?
}

public struct LimitsAccount: Codable, Sendable, Equatable, Hashable {
    public var id: String
    public var label: String?
}

public struct AgentLimits: Codable, Sendable, Equatable, Hashable {
    public var account: LimitsAccount?
    public var plan: String?
    public var windows: [LimitWindow]?
    public var extraUsage: ExtraUsage?
    public var credits: LimitCredits?
    public var resets: [LimitReset]?
    public var resetsQuery: ResetsQuery?
    public var checkedAt: String?

    public var resetCount: Int { (resets ?? []).reduce(0) { $0 + max(0, $1.count) } }

    public func restores(_ reset: LimitReset) -> String {
        let names = reset.clears.compactMap { id in windows?.first { $0.id == id }?.displayLabel }
        return String(localized: "\(names.joined(separator: String(localized: "和", bundle: .module)))恢复满额", bundle: .module)
    }
}

public struct LimitsEntry: Codable, Sendable, Equatable, Hashable {
    public var agent: String
    public var limits: AgentLimits?

    public init(agent: String, limits: AgentLimits?) {
        self.agent = agent
        self.limits = limits
    }
}

public struct HostLimits<Host> {
    public var host: Host
    public var entry: LimitsEntry
    public var borrowed: Bool
    /// Identifies which machine owns the underlying account when `entry.limits?.account` is nil:
    /// the host itself when locally installed, or the lender machine when borrowed.
    public var source: String

    public init(host: Host, entry: LimitsEntry, borrowed: Bool, source: String) {
        self.host = host
        self.entry = entry
        self.borrowed = borrowed
        self.source = source
    }
}

public struct AccountLimits<Host> {
    public var key: String
    public var host: Host
    public var entry: LimitsEntry
    public var borrowed: Bool

    public init(key: String, host: Host, entry: LimitsEntry, borrowed: Bool) {
        self.key = key
        self.host = host
        self.entry = entry
        self.borrowed = borrowed
    }
}

extension LimitsEntry {
    public var accountKey: String {
        let windows = (limits?.windows ?? []).map { "\($0.id) \($0.resetsAt ?? "")" }.sorted()
        return limits?.account.map { "\(agent) \($0.id)" } ?? "\(agent) \(limits?.plan ?? "") \(windows)"
    }

    public static func perAccount(_ entries: [LimitsEntry]) -> [LimitsEntry] {
        var latest: [String: LimitsEntry] = [:]
        var order: [String] = []
        for entry in entries {
            let key = entry.accountKey
            if latest[key] == nil { order.append(key) }
            if let kept = latest[key], kept.limits?.checkedAt ?? "" >= entry.limits?.checkedAt ?? "" { continue }
            latest[key] = entry
        }
        return order.compactMap { latest[$0] }.sorted { $0.agent < $1.agent }
    }

    /// Combines limit readings across machines by account: when `account` is present, merges by
    /// account id; when absent (such as Antigravity), merges by `source` (the machine where the
    /// harness actually runs) rather than window reset times. Keeps the freshest numbers and picks
    /// the owning machine stably—preferring the first local installation, never flipping on
    /// `checkedAt`.
    public static func perAccountByHost<Host>(_ reports: [HostLimits<Host>]) -> [AccountLimits<Host>] {
        var grouped: [String: AccountLimits<Host>] = [:]
        var order: [String] = []
        for report in reports {
            let key = report.entry.limits?.account.map { "\(report.entry.agent) \($0.id)" }
                ?? "\(report.entry.agent) @\(report.source)"
            if var kept = grouped[key] {
                if (report.entry.limits?.checkedAt ?? "") > (kept.entry.limits?.checkedAt ?? "") {
                    kept.entry = report.entry
                }
                if kept.borrowed && !report.borrowed {
                    kept.host = report.host
                    kept.borrowed = false
                }
                grouped[key] = kept
            } else {
                order.append(key)
                grouped[key] = AccountLimits(key: key, host: report.host, entry: report.entry, borrowed: report.borrowed)
            }
        }
        return order.compactMap { grouped[$0] }
    }
}

public struct LimitsResult: Codable, Sendable { public var agents: [LimitsEntry] }

extension LimitReset {
    public var expiry: String {
        var parts: [String] = []
        if let date = TimeText.reset(expiresAt) { parts.append(String(localized: "\(date) 到期", bundle: .module)) }
        if count > 1 { parts.append(String(localized: "limits.times", defaultValue: "\(count) 次", bundle: .module)) }
        return parts.joined(separator: " · ")
    }
}

extension LimitsResetResult {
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

public struct LimitsDisplay: Codable, Sendable, Equatable {
    public var order: [String]
    public var hidden: [String]
    public var at: String

    public init(order: [String] = [], hidden: [String] = [], at: String = "") {
        self.order = order
        self.hidden = hidden
        self.at = at
    }

    public func shows(_ agent: String) -> Bool { !hidden.contains(agent) }

    public func arranged(_ agents: [String]) -> [String] {
        let place = Dictionary(order.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        return agents.enumerated().sorted { (place[$0.element] ?? order.count + $0.offset, $0.offset) < (place[$1.element] ?? order.count + $1.offset, $1.offset) }
            .map(\.element)
    }
}
