import AppKit
import OrZenKit
import SwiftUI

/// Before going back to a turn whose files the Host would put back (it keeps snapshots of the
/// folder): the turns that will fold away as rewound, and the files that would go back to before
/// the turn, each opening to show how. A Host without the full list (`conversation.rewindPreview`)
/// lists the turns this device has; one that cannot show a file's change says so.
@MainActor
enum RewindReview {
    /// `nil` when cancelled, else whether to put the files back as well.
    static func present(host: HostModel, target: MessageTarget, files: [CheckpointFile], window: NSWindow?) async -> Bool? {
        guard let parent = window ?? NSApp.keyWindow else { return nil }
        return await withCheckedContinuation { continuation in
            let sheet = NSWindow(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
            sheet.isReleasedWhenClosed = false
            let content = RewindReviewContent(host: host, target: target, files: files) { [weak parent] answer in
                parent?.endSheet(sheet)
                sheet.orderOut(nil)
                continuation.resume(returning: answer)
            }
            sheet.contentViewController = NSHostingController(rootView: content)
            parent.beginSheet(sheet)
        }
    }
}

private struct RewindReviewContent: View {
    var host: HostModel
    var target: MessageTarget
    var files: [CheckpointFile]
    var finish: (Bool?) -> Void
    @State private var turns: [RewoundTurn] = []
    @State private var restore = false
    @State private var opened: String?
    @State private var changes: [String: Change] = [:]

    enum Change { case loading, shown(String), unavailable(String) }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("从这一轮重来").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
            Text(verbatim: target.text.isEmpty ? String(localized: "附件") : target.text)
                .font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(3)
                .padding(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(Theme.bubble), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            section(String(localized: "会回退 \(turns.count) 轮"), height: CGFloat(turns.count) * 22) {
                ForEach(turns) { turn in
                    HStack(spacing: 10) {
                        Text(verbatim: turn.text).lineLimit(1).foregroundStyle(Color(Theme.t2))
                        Spacer(minLength: 8)
                        Text(verbatim: TimeText.ago(turn.createdAt, now: TimeText.minute())).foregroundStyle(Color(Theme.t3))
                    }.font(.orzenMeta).frame(height: 22)
                }
            }
            Toggle(isOn: $restore) {
                Text("同时还原文件").font(.orzenUI).foregroundStyle(Color(Theme.t1))
            }.toggleStyle(CheckToggleStyle())
            // A scroll view in a sheet takes no height of its own: as tall as its rows, up to a point.
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(files, id: \.path) { file in fileRow(file) }
                }
            }.frame(height: opened == nil ? min(220, CGFloat(files.count) * 26) : 220)
            HStack {
                Spacer()
                CardButton(title: String(localized: "取消"), style: .soft, shortcut: .cancelAction) { finish(nil) }
                CardButton(title: restore ? String(localized: "还原文件并重来") : String(localized: "重来"), style: .solid, shortcut: .defaultAction) { finish(restore) }
            }
        }
        .frame(width: 520)
        .sheetSurface()
        .task { await loadTurns() }
    }

    private func section<Content: View>(_ title: String, height: CGFloat, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: title).font(.orzenMeta).foregroundStyle(Color(Theme.t3))
            ScrollView { VStack(alignment: .leading, spacing: 0) { content() } }.frame(height: min(132, height))
        }
    }

    /// A file that would go back, opening to its change as it would be undone.
    private func fileRow(_ file: CheckpointFile) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { toggle(file.path) } label: {
                HStack(spacing: 8) {
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                        .rotationEffect(.degrees(opened == file.path ? 90 : 0)).foregroundStyle(Color(Theme.t3))
                    Text(verbatim: file.path).lineLimit(1).truncationMode(.middle).foregroundStyle(Color(Theme.t1))
                    Spacer(minLength: 8)
                    Text(Self.status(file.status)).foregroundStyle(Color(Theme.t3))
                }
                .font(.orzenMeta).frame(height: 24).contentShape(Rectangle())
            }.buttonStyle(.plain)
            if opened == file.path {
                switch changes[file.path] {
                case .shown(let diff): DiffPreview(path: file.path, diff: diff)
                case .unavailable(let reason): Text(verbatim: reason).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).padding(.leading, 17)
                case .loading, nil: ProgressView().controlSize(.small).padding(.leading, 17)
                }
            }
        }
    }

    private static func status(_ status: String?) -> String {
        switch status {
        case "A": String(localized: "删除")
        case "D": String(localized: "恢复")
        default: String(localized: "改回")
        }
    }

    /// The Host's full list when it has one; else the turns this device holds from this one on.
    private func loadTurns() async {
        let model = host.open(target.conversationId)
        let start = model.turns[target.turnId]?.position ?? .min
        turns = model.turns.values.filter { $0.position >= start && !$0.isReverted && !$0.isQueued }
            .sorted { $0.position < $1.position }
            .map { RewoundTurn(id: $0.id, text: Self.firstLine($0.inputText), createdAt: $0.createdAt) }
        guard let listed = await host.rewoundTurns(target.conversationId, from: target.turnId) else { return }
        turns = listed.map { RewoundTurn(id: $0.id, text: Self.firstLine($0.text), createdAt: $0.createdAt) }
    }

    private func toggle(_ path: String) {
        withAnimation(.easeOut(duration: 0.15)) { opened = opened == path ? nil : path }
        guard opened == path, changes[path] == nil else { return }
        changes[path] = .loading
        Task {
            if let found = await host.restorePatch(target.conversationId, turnId: target.turnId, path: path) {
                changes[path] = found.patch.isEmpty ? .unavailable(String(localized: "没有内容上的改动")) : .shown(found.patch + (found.truncated ? "\n…" : ""))
            } else {
                changes[path] = .unavailable(String(localized: "这台主机的 Host 不能预览改动"))
            }
        }
    }

    private static func firstLine(_ text: String) -> String {
        let line = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        return line.isEmpty ? String(localized: "附件") : line
    }
}

extension RewoundTurn: Identifiable {}
