import OrZenKit
import SwiftUI

/// The sessions an agent kept before the Host owned conversations, to bring in: the chosen ones
/// become conversations that go on in the same session. Opened from 导入旧会话 in the extensions.
struct ImportSheet: View {
    var host: HostModel
    @Environment(\.dismiss) private var dismiss
    @State private var agent = ""
    @State private var query = ""
    @State private var sessions: [ImportCandidate] = []
    @State private var chosen: Set<String> = []
    @State private var loading = false
    @State private var importing = false
    @State private var error: String?
    @State private var result: (imported: Int, failed: Int)?

    /// The Host imports at most this many in one call.
    private static let batch = 50

    /// Each agent once: its ways of running it share its sessions.
    private var agents: [AgentInfo] { host.agents.filter { $0.available && $0.capabilities?.importable == true } }

    /// Matching what is typed, in the title or the folder.
    private var shown: [ImportCandidate] {
        let words = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !words.isEmpty else { return sessions }
        return sessions.filter { $0.title.lowercased().contains(words) || $0.cwd.lowercased().contains(words) }
    }

    private var selectable: [ImportCandidate] { shown.filter { !$0.imported } }
    private var allSelected: Bool { !selectable.isEmpty && selectable.allSatisfy { chosen.contains($0.nativeId) } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("导入旧会话").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
                Spacer()
                if agents.count > 1 {
                    CapsuleChoice(options: agents.map { .init(id: $0.id, title: $0.name) }, chosen: agent) { agent = $0 }
                }
            }
            HStack(spacing: 8) {
                TextField("", text: $query).textFieldStyle(.plain).inputBox(String(localized: "搜索标题或文件夹"), empty: query.isEmpty)
                if !selectable.isEmpty {
                    CardButton(title: allSelected ? String(localized: "取消全选") : String(localized: "全选"), style: .soft) {
                        if allSelected { chosen.subtract(selectable.map(\.nativeId)) }
                        else { chosen.formUnion(selectable.map(\.nativeId)) }
                    }
                    .disabled(importing)
                }
            }
            list
            footer
        }
        .sheetSurface()
        .frame(width: 580, height: 540)
        .task {
            if agent.isEmpty { agent = agents.first?.id ?? "" }
            await load()
        }
        .onChange(of: agent) { _, _ in
            // Another agent's sessions are not this one's: cleared at once, not left under the
            // spinner while the list loads.
            sessions = []
            chosen = []
            result = nil
            Task { await load() }
        }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(shown.enumerated()), id: \.element.id) { index, session in
                    ImportRow(session: session, chosen: chosen.contains(session.nativeId), first: index == 0) {
                        if chosen.contains(session.nativeId) { chosen.remove(session.nativeId) } else { chosen.insert(session.nativeId) }
                    }
                }
            }
            .padding(.vertical, 4)
        }
        .frame(maxHeight: .infinity)
        .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay {
            if loading {
                ProgressView().controlSize(.small)
            } else if shown.isEmpty, error == nil {
                Text(query.isEmpty ? String(localized: "没有旧会话") : String(localized: "没有找到")).font(.orzenUI).foregroundStyle(Color(Theme.t3))
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 8) {
            Group {
                if let error {
                    Text(error).foregroundStyle(Color(Theme.fail)).lineLimit(2)
                } else if let result {
                    Text(result.failed > 0 ? String(localized: "导入了 \(result.imported) 个，\(result.failed) 个没有成功") : String(localized: "导入了 \(result.imported) 个"))
                        .foregroundStyle(Color(Theme.t2))
                } else if !chosen.isEmpty {
                    Text("已选 \(chosen.count) 个").foregroundStyle(Color(Theme.t3))
                }
            }
            .font(.orzenMeta)
            Spacer()
            CardButton(title: String(localized: "关闭"), style: .soft, shortcut: .cancelAction) { dismiss() }
            CardButton(title: importing ? String(localized: "正在导入…") : String(localized: "导入"), style: .solid, shortcut: .defaultAction) {
                Task { await run() }
            }
            .disabled(chosen.isEmpty || importing)
        }
    }

    private func load() async {
        guard !agent.isEmpty else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            let list: ImportCandidates = try await host.request("import.candidates", ["agent": .string(agent), "limit": .number(200)])
            sessions = list.sessions
        } catch {
            sessions = []
            self.error = error.localizedDescription
        }
    }

    private func run() async {
        importing = true
        error = nil
        defer { importing = false }
        let ids = sessions.map(\.nativeId).filter(chosen.contains)
        var imported = 0, failed = 0
        do {
            for start in stride(from: 0, to: ids.count, by: Self.batch) {
                let part = Array(ids[start..<min(ids.count, start + Self.batch)])
                let done: ImportResult = try await host.request("import.run", ["agent": .string(agent), "nativeIds": .array(part.map { .string($0) })])
                imported += done.imported.count
                failed += done.failed.count
            }
        } catch {
            self.error = error.localizedDescription
        }
        result = (imported, failed)
        chosen = []
        await load()
    }
}

/// A session to choose: its mark, its title, where it ran and when; one already in shows so and
/// cannot be chosen again.
private struct ImportRow: View {
    var session: ImportCandidate
    var chosen: Bool
    var first: Bool
    var toggle: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 10) {
                Image(systemName: session.imported ? "checkmark.circle" : chosen ? "checkmark.square.fill" : "square")
                    .font(.system(size: 13)).foregroundStyle(Color(chosen ? Theme.t1 : Theme.t3)).frame(width: 16)
                VStack(alignment: .leading, spacing: 2) {
                    Text(session.title.isEmpty ? String(localized: "没有标题") : session.title)
                        .font(.orzenUI).foregroundStyle(Color(session.imported ? Theme.t3 : Theme.t1)).lineLimit(1)
                    HStack(spacing: 0) {
                        Text(session.cwd.isEmpty ? String(localized: "聊天") : URL(fileURLWithPath: session.cwd).lastPathComponent)
                        if let time = session.updatedAt.map({ TimeText.ago($0) }), !time.isEmpty { Text(verbatim: " · " + time) }
                        if session.imported {
                            Text(verbatim: " · ") + Text("已导入")
                        } else if !session.folderExists, !session.cwd.isEmpty {
                            Text(verbatim: " · ") + Text("文件夹不在了").foregroundColor(Color(Theme.warm))
                        }
                    }
                    .font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(hover && !session.imported ? Color(Theme.hover) : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .padding(.horizontal, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(session.imported)
        .onHover { hover = $0 }
        .accessibilityValue(session.imported ? String(localized: "已导入") : chosen ? String(localized: "已选") : "")
    }
}

struct ImportCandidate: Decodable, Sendable, Identifiable {
    var nativeId: String
    var title: String
    var cwd: String
    var updatedAt: String?
    var imported: Bool
    var folderExists: Bool
    var id: String { nativeId }
}

private struct ImportCandidates: Decodable, Sendable {
    var sessions: [ImportCandidate]
}

private struct ImportResult: Decodable, Sendable {
    struct Done: Decodable, Sendable { var nativeId: String; var conversationId: String }
    struct Failed: Decodable, Sendable { var nativeId: String; var error: String }
    var imported: [Done]
    var failed: [Failed]
}
