import AppKit
import OrZenKit
import SwiftUI

/// What a line of the usage page opens: the conversations behind a model's tokens or a day's.
enum UsageDetail: Identifiable {
    case model(id: String, name: String)
    case day(String)

    var id: String {
        switch self {
        case .model(let id, _): "model:\(id)"
        case .day(let date): "day:\(date)"
        }
    }
}

/// The conversations behind a line of the usage page, on the machines the page shows, the ones that
/// used the most first. Choosing one opens it in the main window.
struct UsageDetailSheet: View {
    var model: SettingsModel
    var detail: UsageDetail
    @State private var rows: [Row]?
    @Environment(\.dismiss) private var dismiss

    private struct Row: Identifiable {
        var host: HostModel
        var id: String
        var title: String
        var agent: String
        var tokens: Double?
        var turns: Int?
    }

    /// One Host's first page of a model's conversations; the most used are what this is for.
    private static let limit = 50

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: title).font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
            if let rows {
                if rows.isEmpty {
                    Text("没有对话记录。导入的历史和已删除的对话只留下用量。").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
                        .frame(maxWidth: .infinity, minHeight: 96, alignment: .center)
                } else {
                    ScrollView {
                        VStack(spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in line(row, first: index == 0) }
                        }
                    }
                    .frame(maxHeight: 420)
                    // The rows' text on the title's edge.
                    .padding(.horizontal, -16)
                }
            } else {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 96)
            }
            HStack {
                Spacer()
                CardButton(title: String(localized: "完成"), style: .soft, shortcut: .cancelAction) { dismiss() }
            }
        }
        .sheetSurface()
        .frame(width: 520)
        .task { await load() }
    }

    private var title: String {
        switch detail {
        case .model(_, let name): name
        case .day(let date): UsageNumber.date(date) ?? date
        }
    }

    private func line(_ row: Row, first: Bool) -> some View {
        Button { open(row) } label: {
            SettingsRow(title: row.title.isEmpty ? String(localized: "新对话") : row.title, detail: meta(row), first: first) {
                if let tokens = row.tokens {
                    Text(verbatim: UsageNumber.compact(tokens)).font(.system(size: Theme.uiSize).monospacedDigit()).foregroundStyle(Color(Theme.t2))
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func meta(_ row: Row) -> String {
        var parts = [row.host.agentName(row.agent)]
        if model.app.hosts.count > 1 { parts.insert(row.host.name, at: 0) }
        if let turns = row.turns { parts.append(String(localized: "\(turns) 轮")) }
        return parts.joined(separator: " · ")
    }

    private func open(_ row: Row) {
        model.app.selection = .conversation(host: row.host.id, id: row.id)
        dismiss()
        // Settings stay over the main window: closed, the conversation shows.
        NSApp.windows.first { $0.windowController is SettingsWindowController }?.close()
        NSApp.windows.first { $0.windowController is MainWindowController }?.makeKeyAndOrderFront(nil)
    }

    /// Each machine's part, added as it answers.
    private func load() async {
        let zone = JSONValue.string(TimeZone.current.identifier)
        let detail = self.detail
        var found: [Row] = []
        await model.usageHosts.ask { host -> [Row] in
            switch detail {
            case .model(let id, _):
                let params: [String: JSONValue] = ["timeZone": zone, "period": .string("all"), "model": .string(id), "limit": .number(Double(Self.limit))]
                guard let page: UsageConversations = try? await host.request("usage.conversations", params) else { return [] }
                return page.rows.map { Row(host: host, id: $0.conversationId, title: $0.title, agent: $0.agent, tokens: $0.tokens, turns: $0.turns) }
            case .day(let date):
                guard let day: UsageDay = try? await host.request("usage.day", ["timeZone": zone, "date": .string(date)]) else { return [] }
                return day.conversations.map { Row(host: host, id: $0.id, title: $0.title, agent: $0.agent) }
            }
        } answered: { _, part in
            found += part
            rows = found.sorted { ($0.tokens ?? 0) > ($1.tokens ?? 0) }
        }
    }
}

private struct UsageDay: Decodable, Sendable { var conversations: [Conversation] }
