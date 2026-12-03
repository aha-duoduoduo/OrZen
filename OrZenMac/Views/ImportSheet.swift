import AppKit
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
    /// New folders for sessions whose own is gone, by session.
    @State private var directories: [String: String] = [:]
    @State private var loading = false
    @State private var importing = false
    @State private var error: String?
    @State private var result: SelectedProgress?
    /// The list asked for last: an answer to an earlier one, or for another agent, is let go.
    @State private var asking = 0
    /// A folder chosen on another machine, for this session.
    @State private var relocating: String?

    /// Each agent once: its ways of running it share its sessions.
    private var agents: [AgentInfo] { host.agents.filter { $0.available && $0.capabilities?.importable == true } }

    /// Matching what is typed, in the title or the folder.
    private var shown: [ImportCandidate] {
        let words = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !words.isEmpty else { return sessions }
        return sessions.filter { $0.title.lowercased().contains(words) || $0.cwd.lowercased().contains(words) }
    }

    private var selectable: [ImportCandidate] { shown.filter(\.choosable) }
    private var allSelected: Bool { !selectable.isEmpty && selectable.allSatisfy { chosen.contains($0.nativeId) } }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("导入旧会话").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
                Spacer()
                if agents.count > 1 {
                    CapsuleChoice(options: agents.map { .init(id: $0.id, title: $0.name) }, chosen: agent) { agent = $0 }
                        .disabled(importing)
                }
            }
            HStack(spacing: 8) {
                TextField("", text: $query).textFieldStyle(.plain).inputBox(String(localized: "搜索标题或文件夹"), empty: query.isEmpty)
                if !selectable.isEmpty {
                    CardButton(title: allSelected ? String(localized: "取消全选") : String(localized: "全选 \(selectable.count) 个"), style: .soft) {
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
            await followRunning()
        }
        .onChange(of: agent) { _, _ in
            // Another agent's sessions are not this one's: cleared at once, not left under the
            // spinner while the list loads.
            sessions = []
            chosen = []
            directories = [:]
            result = nil
            error = nil
            Task { await load() }
        }
        .sheet(item: Binding(get: { relocating.map(Relocating.init) }, set: { relocating = $0?.id })) { entry in
            RemoteFolderSheet(host: host, choose: { path in
                directories[entry.id] = path
                chosen.insert(entry.id)
                relocating = nil
            }, close: { relocating = nil })
        }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(Array(shown.enumerated()), id: \.element.id) { index, session in
                    ImportRow(session: session, chosen: chosen.contains(session.nativeId), first: index == 0,
                              newFolder: directories[session.nativeId], relocate: { relocate(session) }) {
                        if chosen.contains(session.nativeId) { chosen.remove(session.nativeId) } else { chosen.insert(session.nativeId) }
                    }
                    .disabled(importing)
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
                } else if let result, importing {
                    Text("正在导入 \(result.done) / \(result.total)").monospacedDigit().foregroundStyle(Color(Theme.t2))
                } else if let result {
                    if let first = result.failed.first {
                        Text("导入了 \(result.imported) 个，\(result.failed.count) 个没有成功：\(first.error)").foregroundStyle(Color(Theme.fail)).lineLimit(2)
                    } else {
                        Text("导入了 \(result.imported) 个").foregroundStyle(Color(Theme.t2))
                    }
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

    /// Every session the agent keeps: the Host lists them all, searching is done here.
    private func load() async {
        guard !agent.isEmpty else { return }
        asking += 1
        let asked = (agent, asking)
        loading = true
        do {
            let list: ImportCandidates = try await host.request("import.candidates", ["agent": .string(asked.0), "all": .bool(true)])
            guard asked == (agent, asking) else { return }
            sessions = list.sessions
            let known = Set(list.sessions.filter(\.choosable).map(\.nativeId))
            chosen.formIntersection(known)
        } catch {
            guard asked == (agent, asking) else { return }
            sessions = []
            self.error = error.localizedDescription
        }
        loading = false
    }

    /// The Host imports the choice in the background, the sheet following it: closing it or a
    /// slow session does not cut the choice short.
    private func run() async {
        let ids = sessions.map(\.nativeId).filter(chosen.contains)
        let repairs = sessions.filter { $0.imported && chosen.contains($0.nativeId) }.map { JSONValue.string($0.nativeId) }
        let moved = directories.filter { chosen.contains($0.key) }.mapValues { JSONValue.string($0) }
        error = nil
        result = nil
        importing = true
        do {
            let started: SelectedReply = try await host.request("import.selected", [
                "agent": .string(agent), "id": .string(UUID().uuidString), "nativeIds": .array(ids.map { .string($0) }),
                "directories": .object(moved), "repairs": .array(repairs)
            ])
            result = started.progress
            await follow(started.progress?.id)
        } catch {
            self.error = error.localizedDescription
            importing = false
        }
    }

    /// A choice still being imported from before the sheet was opened again.
    private func followRunning() async {
        guard let reply: SelectedReply = try? await host.request("import.selectedProgress"), let progress = reply.progress, progress.running else { return }
        importing = true
        result = progress
        await follow(progress.id)
    }

    private func follow(_ id: String?) async {
        guard let id else { importing = false; return }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(1))
            guard let reply: SelectedReply = try? await host.request("import.selectedProgress", ["id": .string(id)]), let now = reply.progress else { continue }
            result = now
            guard !now.running else { continue }
            // Those that came in are done with; the rest stay chosen, to try again.
            chosen.subtract(now.succeeded)
            for done in now.succeeded { directories[done] = nil }
            break
        }
        importing = false
        await load()
    }

    /// A new place for a session whose folder is gone: this Mac's own panel, another machine's
    /// folders read through its Host.
    private func relocate(_ session: ImportCandidate) {
        guard host.id == LocalHost.key else { return relocating = session.nativeId }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.prompt = String(localized: "选择")
        if panel.runModal() == .OK, let url = panel.url {
            directories[session.nativeId] = url.path
            chosen.insert(session.nativeId)
        }
    }
}

private struct Relocating: Identifiable { var id: String }

/// Another machine's folders, to choose one.
private struct RemoteFolderSheet: View {
    @State private var browser: FolderBrowsing
    var close: () -> Void

    init(host: HostModel, choose: @escaping (String) -> Void, close: @escaping () -> Void) {
        _browser = State(initialValue: FolderBrowsing(host: host, choose: choose))
        self.close = close
    }

    var body: some View {
        FolderBrowser(browser: browser, close: close)
            .frame(width: PaletteView.width, height: FolderBrowser.barHeight * 2 + FolderBrowser.listHeight + 2)
            .task { browser.open(nil) }
    }
}

/// A session to choose: its mark, its title, where it ran and when; one already in shows so and
/// cannot be chosen again.
private struct ImportRow: View {
    var session: ImportCandidate
    var chosen: Bool
    var first: Bool
    /// The folder chosen for a session whose own is gone.
    var newFolder: String?
    var relocate: () -> Void
    var toggle: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 10) {
                Image(systemName: !session.choosable ? "checkmark.circle" : chosen ? "checkmark.square.fill" : "square")
                    .font(.system(size: 13)).foregroundStyle(Color(chosen ? Theme.t1 : Theme.t3)).frame(width: 16)
                VStack(alignment: .leading, spacing: 2) {
                    Text(session.title.isEmpty ? String(localized: "没有标题") : session.title)
                        .font(.orzenUI).foregroundStyle(Color(session.choosable ? Theme.t1 : Theme.t3)).lineLimit(1)
                    HStack(spacing: 0) {
                        Text(session.cwd.isEmpty ? String(localized: "聊天") : URL(fileURLWithPath: session.cwd).lastPathComponent)
                        if let time = session.updatedAt.map({ TimeText.ago($0) }), !time.isEmpty { Text(verbatim: " · " + time) }
                        if session.repairable == true {
                            Text(verbatim: " · ") + Text("已导入，可补回图片和文件")
                        } else if session.imported {
                            Text(verbatim: " · ") + Text("已导入")
                        } else if let newFolder {
                            Text(verbatim: " · ") + Text("改到 \(URL(fileURLWithPath: newFolder).lastPathComponent)")
                        } else if !session.folderExists, !session.cwd.isEmpty {
                            Text(verbatim: " · ") + Text("文件夹不在了").foregroundColor(Color(Theme.warm))
                        }
                    }
                    .font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                }
                Spacer(minLength: 0)
                if !session.imported, !session.folderExists, !session.cwd.isEmpty {
                    CardButton(title: String(localized: "选择文件夹…"), style: .soft, small: true, action: relocate)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(hover && session.choosable ? Color(Theme.hover) : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .padding(.horizontal, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!session.choosable)
        .onHover { hover = $0 }
        .accessibilityValue(!session.choosable ? String(localized: "已导入") : chosen ? String(localized: "已选") : "")
    }
}

struct ImportCandidate: Decodable, Sendable, Identifiable {
    var nativeId: String
    var title: String
    var cwd: String
    var updatedAt: String?
    var imported: Bool
    var folderExists: Bool
    /// Imported before images and files were kept: choosing it again adds them.
    var repairable: Bool?
    var id: String { nativeId }
    var choosable: Bool { !imported || repairable == true }
}

private struct ImportCandidates: Decodable, Sendable {
    var sessions: [ImportCandidate]
}

private struct SelectedReply: Decodable, Sendable {
    var progress: SelectedProgress?
}

private struct SelectedProgress: Decodable, Sendable {
    struct Failed: Decodable, Sendable { var nativeId: String; var error: String }
    var id: String
    var running: Bool
    var total: Int
    var done: Int
    var imported: Int
    var failed: [Failed]
    var succeeded: [String]
}
