import OrZenKit
import SwiftUI

/// A project's team: its conversations grouped by whether they need you, run or rest, each with
/// its role, where it runs and the tasks in its hands; the task board, whose states can be changed;
/// and the conversation releasing the project, when one is. A conversation opens with a click. It
/// reads the board again whenever the Host says it changed.
struct TeamPanel: View {
    var host: HostModel
    var cwd: String
    /// Opens a conversation of the project; the panel goes.
    var open: (String) -> Void
    var close: () -> Void
    @State private var board = TeamBoard()
    @State private var problem: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let release = board.release { releaseLine(release) }
                    let members = Team.members(of: host, cwd: cwd)
                    ForEach(Team.Group.allCases, id: \.self) { group in
                        let shown = members.filter { Team.group($0) == group }
                        if !shown.isEmpty {
                            label(group.name)
                            ForEach(shown) { member($0) }
                        }
                    }
                    if !board.tasks.isEmpty {
                        label(String(localized: "任务"))
                        ForEach(Team.ordered(board.tasks)) { task($0) }
                    }
                    if let problem {
                        Text(verbatim: problem).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).padding(.top, 12).padding(.horizontal, Self.inset)
                    }
                }
                .padding(.horizontal, Self.edge)
                .padding(.bottom, 8)
            }
            #if os(macOS)
            HStack {
                Spacer()
                CardButton(title: String(localized: "完成"), style: .soft, shortcut: .cancelAction) { close() }
            }
            .padding(.top, 12)
            #endif
        }
        #if os(macOS)
        .frame(width: 520, height: 560)
        .sheetSurface()
        #else
        .background(Color(Theme.ground))
        #endif
        .task(id: host.teamChanges[cwd]) { await load() }
    }

    /// Where the rows' boxes and the release's start: on the Mac the sheet's own padding is the
    /// edge; on the phone they keep in from the screen's edges, as the list's rows do.
    #if os(macOS)
    private static let edge: CGFloat = 0
    #else
    private static let edge: CGFloat = 8
    #endif
    /// The rows' marks start this far in their boxes, the section labels at the same place.
    private static let inset: CGFloat = 12

    private var header: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(verbatim: host.placeName(cwd)).font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1)).lineLimit(1)
            Text("团队").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t3))
            Spacer(minLength: 8)
            #if !os(macOS)
            Button { close() } label: {
                Image(systemName: "xmark").font(.system(size: 15, weight: .semibold)).foregroundStyle(Color(Theme.t2))
                    .frame(width: Theme.control, height: Theme.control)
                    .background(Color(Theme.sel), in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("关闭"))
            #endif
        }
        #if os(macOS)
        .padding(.bottom, 6)
        #else
        .padding(EdgeInsets(top: 20, leading: Self.edge + Self.inset, bottom: 6, trailing: 16))
        #endif
    }

    private func label(_ text: String) -> some View {
        Text(verbatim: text).font(.system(size: Theme.metaSize, weight: .semibold)).foregroundStyle(Color(Theme.t3))
            .padding(.top, 16).padding(.bottom, 4).padding(.leading, Self.inset)
    }

    private func releaseLine(_ release: TeamRelease) -> some View {
        Button { open(release.conversationId) } label: {
            HStack(spacing: 10) {
                Image(systemName: "shippingbox").font(.system(size: Theme.metaSize + 1)).foregroundStyle(Color(Theme.warm)).frame(width: Self.mark)
                Text(verbatim: String(localized: "\(release.title) 正在发版").spacedName).font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                if let note = release.note, !note.isEmpty {
                    Text(verbatim: note).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                }
                Spacer(minLength: 8)
                Text(verbatim: TimeText.ago(release.since)).font(.orzenMeta).foregroundStyle(Color(Theme.t3))
            }
            .padding(EdgeInsets(top: 10, leading: Self.inset, bottom: 10, trailing: Self.inset))
            .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.top, 10)
    }

    /// The column of marks before the rows' words.
    private static let mark: CGFloat = 14

    private func member(_ conversation: Conversation) -> some View {
        let tasks = board.tasks.filter { $0.held(by: conversation.id) }.count
        let detail = [conversation.duty, Team.runsOn(conversation, host: host), tasks > 0 ? String(localized: "\(tasks) 项任务") : nil].compactMap { $0 }.joined(separator: " · ")
        let dot = StateDot(SidebarModel.glyph(conversation)) ?? .done
        return Button { open(conversation.id) } label: {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Dot(state: dot).frame(width: Self.mark)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(verbatim: conversation.title.isEmpty ? String(localized: "新对话") : conversation.title)
                            .font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                        Spacer(minLength: 8)
                        if conversation.isCoordinator { CoordinatorMark() }
                    }
                    Text(verbatim: detail).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                }
            }
            .padding(EdgeInsets(top: 7, leading: Self.inset, bottom: 7, trailing: Self.inset))
            .contentShape(Rectangle())
        }
        .buttonStyle(RowPress())
    }

    private func task(_ task: TeamTask) -> some View {
        let done = task.status == "done"
        let holder = (task.owner ?? task.assignee).flatMap { host.conversations[$0] }.map { $0.title.isEmpty ? String(localized: "新对话") : $0.title }
        let detail = [holder, task.release.map { String(localized: "版本 \($0)") }, task.note.isEmpty ? nil : task.note].compactMap { $0 }.joined(separator: " · ")
        return HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: Self.symbol(task.status)).font(.system(size: Theme.metaSize))
                .foregroundStyle(Color(task.status == "blocked" ? Theme.warm : done ? Theme.t3 : Theme.t2)).frame(width: Self.mark)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: task.title).font(.orzenUI).foregroundStyle(Color(done ? Theme.t3 : Theme.t1)).lineLimit(2)
                if !detail.isEmpty {
                    Text(verbatim: detail).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(2)
                }
            }
            Spacer(minLength: 8)
            Menu {
                ForEach(TeamTask.statuses, id: \.self) { status in
                    Button { change(task, to: status) } label: {
                        if status == task.status { Label(TeamTask.name(status), systemImage: "checkmark") } else { Text(TeamTask.name(status)) }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(verbatim: TeamTask.name(task.status))
                    #if !os(macOS)
                    Image(systemName: "chevron.up.chevron.down").font(.system(size: Theme.metaSize - 3, weight: .semibold))
                    #endif
                }
                .font(.orzenMeta).foregroundStyle(Color(Theme.t2))
            }
            #if os(macOS)
            .menuStyle(.borderlessButton)
            .menuIndicator(.visible)
            #endif
            .fixedSize()
            .accessibilityLabel(Text("任务状态：\(TeamTask.name(task.status))"))
        }
        .padding(EdgeInsets(top: 7, leading: Self.inset, bottom: 7, trailing: Self.inset))
    }

    private static func symbol(_ status: String) -> String {
        switch status {
        case "claimed": "circle.lefthalf.filled"
        case "blocked": "exclamationmark.circle"
        case "done": "checkmark.circle"
        default: "circle"
        }
    }

    private func load() async {
        do {
            board = try await host.team(cwd)
            problem = nil
        } catch {
            problem = error.localizedDescription
        }
    }

    private func change(_ task: TeamTask, to status: String) {
        guard status != task.status else { return }
        Task {
            do { try await host.setTaskStatus(cwd, taskId: task.id, status: status) } catch { problem = error.localizedDescription }
        }
    }
}

/// The coordinator's mark after its name, as the lists show it; a role is the conversation's name.
struct CoordinatorMark: View {
    var body: some View {
        Image(systemName: "point.3.connected.trianglepath.dotted")
            .font(.system(size: Theme.metaSize - 2))
            .foregroundStyle(Color(Theme.t3))
            .accessibilityLabel(Text("协调"))
    }
}

/// A conversation's state as the list's rows end in it, still: not seen yet, it has a hole in its middle.
private struct Dot: View {
    var state: StateDot

    var body: some View {
        let color = Color(state.color).opacity(state.strength)
        Group {
            if state == .unread || state == .failedUnread {
                Circle().strokeBorder(color, lineWidth: StateDot.diameter * 0.3)
            } else {
                Circle().fill(color)
            }
        }
        .frame(width: StateDot.diameter, height: StateDot.diameter)
    }
}

/// A row that lights up under the pointer and under a press, as the app's list rows do.
private struct RowPress: ButtonStyle {
    /// As the lists' rows are rounded.
    #if os(macOS)
    static let radius = Theme.fillRadius(Theme.control)
    #else
    static let radius: CGFloat = 12
    #endif

    func makeBody(configuration: Configuration) -> some View { Lit(configuration: configuration) }

    private struct Lit: View {
        var configuration: Configuration
        @State private var hovering = false

        var body: some View {
            configuration.label
                .background(Color(configuration.isPressed ? Theme.sel : hovering ? Theme.hover : .clear),
                            in: RoundedRectangle(cornerRadius: RowPress.radius, style: .continuous))
                #if os(macOS)
                .onHover { hovering = $0 }
                #endif
        }
    }
}
