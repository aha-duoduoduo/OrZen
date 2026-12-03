import OrZenKit
import SwiftUI

/// Two agents' global rules side by side, item by item under their sections: the same quiet,
/// written differently in the warm color, an item only one has copied to the other with the
/// arrow between them (into the same section there).
struct PromptCompareSheet: View {
    var prompts: PromptsModel
    @Environment(\.dismiss) private var dismiss
    @State private var right = ""
    @State private var items: [AlignedRule] = []
    @State private var copying: String?
    @State private var error: String?

    private var left: String { prompts.agent }
    private var others: [String] { prompts.agents.filter { $0 != left } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                Text("对照全局规则").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
                Spacer()
                Text(verbatim: prompts.agentName(left)).font(.orzenUI).foregroundStyle(Color(Theme.t2))
                Text("和").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
                CapsuleChoice(options: others.map { .init(id: $0, title: prompts.agentName($0)) }, chosen: right, compact: true) { id in
                    right = id
                    Task { await load() }
                }
            }
            Text(counts).font(.orzenMeta).foregroundStyle(Color(Theme.t3))
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(sections.enumerated()), id: \.offset) { _, section in
                        if !section.name.isEmpty { SettingsSubLabel(text: section.name) }
                        ForEach(section.items) { item in row(item) }
                    }
                    if items.isEmpty {
                        Text("两边都还没有规则").font(.orzenUI).foregroundStyle(Color(Theme.t3)).padding(Theme.rowPad)
                    }
                }
                .padding(.bottom, 12)
            }
            .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            HStack {
                if let error { Text(error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).lineLimit(2) }
                Spacer()
                CardButton(title: String(localized: "完成"), style: .solid, shortcut: .defaultAction) { dismiss() }
            }
        }
        .sheetSurface()
        .frame(width: 820, height: 640)
        .task {
            right = others.first { prompts.host.agent($0)?.isInstalled == true } ?? others.first ?? ""
            await load()
        }
    }

    private var counts: String {
        let only = items.filter { $0.status == "left" || $0.status == "right" }.count
        let changed = items.filter { $0.status == "changed" }.count
        let same = items.filter { $0.status == "same" }.count
        return String(localized: "只在一边 \(only) 条 · 写法不同 \(changed) 条 · 相同 \(same) 条")
    }

    /// The items by section, in the order they come.
    private var sections: [(name: String, items: [AlignedRule])] {
        var result: [(name: String, items: [AlignedRule])] = []
        for item in items {
            if let index = result.firstIndex(where: { $0.name == item.section }) { result[index].items.append(item) } else { result.append((item.section, [item])) }
        }
        return result
    }

    private func row(_ item: AlignedRule) -> some View {
        HStack(alignment: .top, spacing: 8) {
            cell(item.left, item.status)
            Group {
                switch item.status {
                case "left": arrow("arrow.right") { copy(item.left!, from: left, to: right) }
                case "right": arrow("arrow.left") { copy(item.right!, from: right, to: left) }
                case "same": Text("=").font(.orzenMeta).foregroundStyle(Color(Theme.t3)).frame(width: 26, height: 22)
                default: Color.clear.frame(width: 26, height: 22)
                }
            }
            cell(item.right, item.status)
        }
        .padding(.horizontal, Theme.rowPad).padding(.vertical, 3)
    }

    @ViewBuilder private func cell(_ text: String?, _ status: String) -> some View {
        if let text {
            Text(verbatim: text).font(.orzenMeta)
                .foregroundStyle(Color(status == "same" ? Theme.t3 : Theme.t1))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 8).padding(.vertical, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(status == "changed" ? Color(Theme.warm).opacity(0.10) : status == "same" ? Color.clear : Color(Theme.sel),
                            in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        } else {
            Text("没有").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
                .padding(.horizontal, 8).padding(.vertical, 4)
                .frame(maxWidth: .infinity, alignment: .leading)
                .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(Color(Theme.line), style: StrokeStyle(lineWidth: 1, dash: [3])))
        }
    }

    private func arrow(_ symbol: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.system(size: 11, weight: .semibold)).foregroundStyle(Color(Theme.t1))
                .frame(width: 26, height: 22)
                .background(Color(Theme.sel), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(copying != nil)
        .help(String(localized: "复制到另一边的同一节"))
    }

    private func copy(_ line: String, from: String, to: String) {
        copying = line
        Task {
            error = await prompts.change("prompts.copyRules", ["from": .string(from), "to": .string(to), "lines": .array([.string(line)])])
            await load()
            copying = nil
        }
    }

    private func load() async {
        items = await prompts.compare(left, right)
    }
}
