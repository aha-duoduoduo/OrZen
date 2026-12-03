import OrZenKit
import SwiftUI

/// The machine's usage first: four figures over the calendar, then the models; after them each agent's account limits and which of them the usage rings show. Without
/// any usage yet the page opens on the limits.
struct UsageSection: View {
    var model: SettingsModel
    @AppStorage("orzen.usage.calendar") private var mode: UsageCalendarMode = .daily
    @State private var detail: UsageDetail?

    /// Models listed by name; the rest add up in one row.
    private static let listed = 8

    var body: some View {
        if let usage = model.usage {
            SettingsGroupLabel(text: String(localized: "统计")) {
                if model.app.hosts.count > 1 { machines }
                CapsuleChoice(options: UsageCalendarMode.allCases.map { .init(id: $0, title: $0.title) }, chosen: mode) { mode = $0 }
            }
            SettingsCard {
                figures(usage)
                UsageCalendarView(days: usage.days ?? [], mode: mode) { detail = .day($0) }
                    .padding(EdgeInsets(top: 4, leading: 16, bottom: 14, trailing: 16))
            }
            if !usage.models.isEmpty {
                SectionLabelText(text: String(localized: "模型"))
                SettingsCard {
                    ForEach(Array(usage.models.prefix(Self.listed).enumerated()), id: \.offset) { index, row in
                        Button { detail = .model(id: row.model ?? "", name: modelName(row)) } label: {
                            modelRow(row, first: index == 0).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    let rest = usage.models.dropFirst(Self.listed)
                    if !rest.isEmpty {
                        let tokens = rest.reduce(0) { $0 + $1.tokens }
                        SettingsRow(title: String(localized: "其余 \(rest.count) 个模型")) {
                            share(usage.totals.tokens > 0 ? tokens / usage.totals.tokens : 0, tokens: tokens)
                        }
                    }
                }
            }
        } else {
            SettingsPlaceholder(text: String(localized: "读不到用量：主机没有回应，或者它没有记下用量"), loading: !model.usageAnswered)
        }
        // The accounts, whatever machines report them; the machine choice is the figures' alone.
        LimitsSection(hosts: model.app.hosts)
        LimitsDisplaySection(app: model.app)
        Color.clear.frame(height: 0).sheet(item: $detail) { UsageDetailSheet(model: model, detail: $0) }
    }

    /// All the machines added up, or one of them.
    private var machines: some View {
        Picker("", selection: Binding(get: { model.usageAllMachines ? "" : model.machineId }, set: { id in
            if id.isEmpty { model.usageAllMachines = true } else { model.machineId = id; model.usageAllMachines = false }
        })) {
            Text("全部").tag("")
            ForEach(model.app.hosts) { Text($0.name).tag($0.id) }
        }
        .settingsMenu()
    }

    private func agentName(_ id: String) -> String {
        model.app.hosts.first { $0.agent(id) != nil }?.agentName(id) ?? id
    }

    /// The model's name as an agent that ran it lists it now, else as it was listed when last used,
    /// else its id.
    private func modelName(_ row: UsageSummary.Row) -> String {
        let listed = (row.agents ?? []).lazy.flatMap { agent in model.app.hosts.lazy.compactMap { $0.agent(agent)?.listedName(row.model) } }.first
        return listed ?? row.name ?? row.model ?? ""
    }

    /// All the tokens, the busiest day, the model calls, the days in a row.
    private func figures(_ usage: UsageSummary) -> some View {
        HStack(alignment: .top, spacing: 12) {
            figure(UsageNumber.compact(usage.totals.tokens), String(localized: "累计 Token"))
            figure(usage.peakDay.map { UsageNumber.compact($0.tokens) } ?? "—", String(localized: "单日最多"))
            figure(UsageNumber.compact(usage.totals.requests ?? 0), String(localized: "请求次数"))
            figure(String(localized: "\(usage.streak) 天"), String(localized: "连续使用"))
        }
        .padding(EdgeInsets(top: 16, leading: 16, bottom: 12, trailing: 16))
    }

    /// A figure in the middle of its quarter.
    private func figure(_ value: String, _ label: String) -> some View {
        VStack(alignment: .center, spacing: 2) {
            Text(verbatim: value).font(.system(size: 20, weight: .regular).monospacedDigit()).foregroundStyle(Color(Theme.t1))
            Text(verbatim: label).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
        }
        .frame(maxWidth: .infinity)
    }

    private func modelRow(_ row: UsageSummary.Row, first: Bool) -> some View {
        let name = modelName(row)
        // Which agents ran it, how much it read from its cache, what it would cost by the API.
        var detail = (row.agents ?? []).map(agentName)
        if let hit = row.cacheHit { detail.append(String(localized: "缓存命中 \(UsageNumber.percent(hit))")) }
        if row.costUSD >= 0.01 { detail.append(String(format: "$%.2f", row.costUSD)) }
        return SettingsRow(title: name, detail: detail.joined(separator: " · "), first: first) {
            share(row.share ?? 0, tokens: row.tokens)
        }
    }

    private func share(_ share: Double, tokens: Double) -> some View {
        HStack(spacing: 12) {
            ShareBar(fraction: share)
            Text(verbatim: UsageNumber.percent(share)).font(.orzenMeta).monospacedDigit().foregroundStyle(Color(Theme.t3))
                .frame(width: 40, alignment: .trailing)
            Text(verbatim: UsageNumber.compact(tokens)).font(.system(size: Theme.uiSize).monospacedDigit()).foregroundStyle(Color(Theme.t1))
                .frame(width: 64, alignment: .trailing)
        }
    }
}

/// How the calendar shows the days: each day, each week, or the running total.
enum UsageCalendarMode: String, CaseIterable, Identifiable {
    case daily, weekly, cumulative
    var id: Self { self }
    var title: String {
        switch self {
        case .daily: String(localized: "每天")
        case .weekly: String(localized: "每周")
        case .cumulative: String(localized: "累计")
        }
    }
}

/// Numbers on the usage page, short in the app's language (“236亿”, “23.6B”).
enum UsageNumber {
    static func compact(_ value: Double) -> String {
        value.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)))
    }

    static func percent(_ share: Double) -> String {
        share.formatted(.percent.precision(.fractionLength(share > 0 && share < 0.01 ? 1 : 0)))
    }

    /// A summary's `2026-10-18` as “10月18日”.
    static func date(_ key: String) -> String? {
        UsageCalendar.dayFormat().date(from: key)?.formatted(.dateTime.month().day())
    }
}
