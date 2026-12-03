import AppKit
import OrZenKit
import SwiftUI

/// The new-conversation page: the mark; what needs you, runs or just finished, to open in a click;
/// and where the new conversation starts, its recent projects in a card as Claude's new session
/// lists environments. The composer stays at the bottom, where a conversation has it, so it does
/// not jump after the first message.
struct NewConversationView: View {
    @Bindable var app: AppModel
    let ui: WindowState
    /// What is going on now, or the recent days' usage as the settings' calendar has it.
    @AppStorage("orzen.newPage.tab") private var tab = "now"
    /// The connected machines' usage each day, added up as each answers.
    @State private var usage: UsageSummary?
    /// Until the first answers, the calendar chosen last time keeps its tab and its room, rather
    /// than the other tab showing for a moment.
    @State private var usageLoaded = false

    var body: some View {
        PageStack(spacing: 28, clear: Theme.topBar) {
            BrandMark()
                .fill(Color(Theme.t3))
                .frame(width: 30, height: 30)
                .accessibilityHidden(true)
                .layoutValue(key: PageStack.Part.self, value: 0)
            overview
                .layoutValue(key: PageStack.Part.self, value: 1)
            // The machines as tabs over their places, the way the overview's are over its list, each
            // with the sidebar's mark for it.
            VStack(alignment: .leading, spacing: 8) {
                if app.hosts.count > 1 {
                    CapsuleChoice(options: app.hosts.map { host in
                        .machine(host, help: host.isConnected ? host.routeLabel : String(localized: "连不上这台主机"))
                    }, chosen: app.draft.host, compact: true) { host in
                        // Machines list unlike numbers of places: the page grows or shrinks into
                        // its new height, rows fading in and out, rather than jumping there.
                        withAnimation(.easeOut(duration: 0.25)) { app.newConversation(host: host, cwd: .some(nil)) }
                    }
                    .padding(.leading, Self.tabInset)
                }
                PlaceCard(places: places, chosen: app.draft.cwd, name: { app.host(app.draft.host)?.placeName($0) ?? HostModel.placeName($0) },
                          mark: { place in place.flatMap { place in app.host(app.draft.host).flatMap { ProjectIcons.shared.mark(host: $0, cwd: place) } } }) {
                    app.choosePlace($0)
                } choose: { chooseFolder() }
            }
        }
        .frame(width: (400 * (1 + (Theme.fontScale - 1) * 0.5)).rounded())
        // Under the palette or the folder picker the page steps away: its pieces would show
        // around the panel's edges as if they were part of it.
        .opacity(ui.choosingFolder != nil || ui.paletteOpen ? 0 : 1)
        .animation(.easeOut(duration: Theme.quickDuration), value: ui.choosingFolder != nil || ui.paletteOpen)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.bottom, 96)
        .task(id: app.hosts.filter(\.isConnected).map(\.id)) { await loadUsage() }
    }

    /// Two small tabs over their list; without a machine that keeps the week, the list alone.
    @ViewBuilder private var overview: some View {
        let now = activeConversations
        let week = usage.map { Self.recent($0.days ?? []) }.flatMap { $0.isEmpty ? nil : $0 }
        let waiting = !usageLoaded && tab == "week"
        let showsWeek = (week != nil || waiting) && tab == "week"
        if week != nil || waiting || !now.entries.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 12) {
                    if week != nil || waiting {
                        CapsuleChoice(options: [.init(id: "now", title: String(localized: "现在")), .init(id: "week", title: String(localized: "最近 7 天"))],
                                      chosen: showsWeek ? "week" : "now", compact: true) { picked in
                            withAnimation(.easeOut(duration: 0.2)) { tab = picked }
                        }
                        .padding(.leading, Self.tabInset)
                    } else {
                        // As tall as the tabs that take its place once a week has come: the page
                        // does not shift when they do.
                        Text("现在").font(.system(size: Theme.metaSize, weight: .semibold)).foregroundStyle(Color(Theme.t3)).padding(.leading, Self.tabInset + 10)
                            .frame(height: CapsuleHeight.compact)
                    }
                    Spacer(minLength: 0)
                    if !showsWeek, !now.shared.isEmpty {
                        Text(verbatim: now.shared).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1).padding(.trailing, 14)
                    }
                }
                // The tabs from the card's own edge, the place over where the rows end.
                // One tab's list gives its place to the other's, never over it; both in a card as
                // the places below are, so the tabs read as tabs over it, not as its first row.
                ZStack(alignment: .topLeading) {
                    if showsWeek, let week {
                        UsageCalendarView(days: week, mode: .daily)
                            .padding(EdgeInsets(top: 10, leading: 12, bottom: 8, trailing: 12))
                            .transition(.handOff)
                    } else if showsWeek {
                        Color.clear.frame(height: Self.calendarHeight)
                    } else if now.entries.isEmpty {
                        Text("没有进行中的对话").font(.orzenUI).foregroundStyle(Color(Theme.t3))
                            .padding(.horizontal, 10).frame(height: Theme.row)
                            .transition(.handOff)
                    } else {
                        NowList(entries: now.entries) { app.selection = .conversation(host: $0.host, id: $0.id) }.transition(.handOff)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .padding(4)
                .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            }
        }
    }

    /// The connected machines' usage, added together as each answers; machines that keep none
    /// are passed over.
    private func loadUsage() async {
        let zone: [String: JSONValue] = ["timeZone": .string(TimeZone.current.identifier)]
        var found: [UsageSummary] = []
        await app.hosts.filter(\.isConnected).ask { try? await $0.request("usage.summary", zone) as UsageSummary } answered: { _, summary in
            guard let summary else { return }
            found.append(summary)
            withAnimation(.easeOut(duration: 0.2)) {
                usage = UsageSummary.merged(found)
                usageLoaded = true
            }
        }
        if found.isEmpty {
            withAnimation(.easeOut(duration: 0.2)) {
                usage = nil
                usageLoaded = true
            }
        }
    }

    /// The calendar here is as many weeks as fit the card at the settings' largest square, about
    /// five months; older days are left to the settings, so the squares do not shrink to reach them.
    private static let calendarWeeks = 20
    /// The calendar's seven rows, its months under them and its padding, held while it loads.
    private static let calendarHeight: CGFloat = 7 * 14 + 6 * 3 + 20 + 16

    /// The days of the last `calendarWeeks` weeks, this one included.
    private static func recent(_ days: [UsageSummary.Day]) -> [UsageSummary.Day] {
        let calendar = UsageCalendar.calendar
        guard let week = calendar.dateInterval(of: .weekOfYear, for: .now)?.start,
              let start = calendar.date(byAdding: .weekOfYear, value: -(calendarWeeks - 1), to: week) else { return days }
        let first = UsageCalendar.dayFormat(calendar.timeZone).string(from: start)
        return days.filter { $0.date >= first && $0.tokens > 0 }
    }

    // MARK: Now

    struct Active: Identifiable {
        var host: String
        var id: String
        var title: String
        var place: String
        /// Named when it is not the machine chosen below.
        var machine: String?
        /// The project's folder; nil for a chat.
        var cwd: String?
        var glyph: Glyph
        var activityAt: String
    }

    /// How far back the page looks: what needs a look is recent, and twenty thousand conversations
    /// are not read on every change.
    private static let lookBack = 200
    /// Tabs sit in from a card's edge so their words start where the card's marks do.
    private static let tabInset: CGFloat = 6

    /// Waiting for you first, then failed and not yet seen, running, finished and unread; the
    /// newest first in each.
    private var activeConversations: (entries: [Active], shared: String) {
        var found: [Active] = []
        for host in app.hosts {
            for entry in host.sidebar.recent.prefix(Self.lookBack) {
                guard let conversation = host.conversations[entry.id], SidebarIndex.isListed(conversation) else { continue }
                let glyph = SidebarModel.glyph(conversation)
                guard glyph == .needs || glyph == .running || glyph == .awaiting || glyph == .unread || glyph == .failedUnread else { continue }
                let place = host.placeName(conversation.isProject ? conversation.projectPath : nil)
                found.append(Active(host: host.id, id: conversation.id, title: conversation.title.isEmpty ? String(localized: "新对话") : conversation.title,
                                    place: place, cwd: conversation.isProject ? conversation.projectPath : nil, glyph: glyph, activityAt: conversation.activityAt))
            }
        }
        let rank: [Glyph: Int] = [.needs: 0, .failedUnread: 1, .running: 2, .awaiting: 2, .unread: 3]
        var shown = Array(found.sorted { (rank[$0.glyph] ?? 3, $1.activityAt) < (rank[$1.glyph] ?? 3, $0.activityAt) }.prefix(4))
        // Where they are: what all of them share once, on the list's header line, unless it is the
        // place chosen below; what differs, on each row. The machine is named when it is not the
        // one chosen below (a project's name can be on two), as the places under it are its own.
        let machines = Set(shown.map(\.host))
        let onePlace = Set(shown.map { "\($0.host)|\($0.place)" }).count == 1
        func machine(_ host: String) -> String? {
            app.hosts.count > 1 && host != app.draft.host ? app.host(host)?.name : nil
        }
        var shared = ""
        if let first = shown.first, machines.count == 1 {
            let chosen = onePlace && first.host == app.draft.host && first.cwd == app.draft.cwd
            shared = chosen ? "" : onePlace ? [machine(first.host), first.place].compactMap { $0 }.joined(separator: " · ") : machine(first.host) ?? ""
        }
        for index in shown.indices {
            shown[index].machine = onePlace || machines.count == 1 ? nil : machine(shown[index].host)
            if onePlace { shown[index].place = "" }
        }
        return (shown, shared)
    }

    // MARK: Where it starts

    /// The chosen project and the most recent others on the draft's machine, then the chats.
    private var places: [String?] {
        guard let host = app.host(app.draft.host) else { return [nil] }
        var seen = Set<String>()
        var folders: [String] = []
        for entry in host.sidebar.recent.prefix(Self.lookBack) where folders.count < 4 {
            guard let conversation = host.conversations[entry.id], conversation.isProject, seen.insert(conversation.projectPath).inserted else { continue }
            folders.append(conversation.projectPath)
        }
        if let chosen = app.draft.cwd, !folders.contains(chosen) { folders.insert(chosen, at: 0) }
        return folders.map { Optional($0) } + [nil]
    }

    private func chooseFolder() {
        FolderChoice.ask(ui, host: app.draft.host, start: app.draft.cwd) { [app] path in app.choosePlace(path) }
    }
}

/// Conversations that need a look, a line each: state, title, and where it is, unless that is
/// the same for all, said once on the header line above.
private struct NowList: View {
    var entries: [NewConversationView.Active]
    var open: (NewConversationView.Active) -> Void
    /// Where a conversation is gives way to what it is about past this, about a third of the row:
    /// in full, a machine's name and a project's left a title a few words.
    private static var placeWidth: CGFloat { (110 * Theme.fontScale).rounded() }

    private static func width(_ text: String, font: NSFont = Theme.meta()) -> CGFloat {
        ceil((text as NSString).size(withAttributes: [.font: font]).width) + 1
    }
    private static var timeFont: NSFont { .monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular) }

    /// Another machine and the project there; the machine alone when both do not fit, as that is
    /// what the place chosen below does not say.
    private static func place(_ entry: NewConversationView.Active) -> String {
        guard let machine = entry.machine else { return entry.place }
        let both = entry.place.isEmpty ? machine : machine + " · " + entry.place
        return width(both) > placeWidth ? machine : both
    }

    var body: some View {
        // As the sidebar has it, kept current while the page stays open; the times in one column
        // as wide as the widest, so the places end on one edge.
        TimelineView(.everyMinute) { context in
            let now = TimeText.minute(context.date)
            let times = Dictionary(entries.map { ($0.id, TimeText.ago($0.activityAt, now: now)) }) { first, _ in first }
            let timeWidth = times.values.map { Self.width($0, font: Self.timeFont) }.max() ?? 0
            // On the place card's columns: its marks and its words in the same lines, its rows as tall.
            VStack(alignment: .leading, spacing: 0) {
                ForEach(entries) { entry in
                    Button { open(entry) } label: {
                        HStack(spacing: 10) {
                            StateDotIcon(glyph: entry.glyph, size: Theme.iconSize).frame(width: PlaceCard.markWidth)
                            // As the sidebar has a conversation's title, not bold: the place chosen
                            // below is what the page is for, and the mark says what each needs. All
                            // the room the place and the time leave.
                            Text(entry.title)
                                .font(.orzenUI)
                                .foregroundStyle(Color(Theme.t1))
                                .lineLimit(1)
                                .padding(.trailing, 4)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            let place = Self.place(entry)
                            if !place.isEmpty {
                                // Another machine chosen below names others: the new words at once,
                                // not crossing the old ones while the row moves.
                                Text(place).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                                    .contentTransition(.identity)
                                    .frame(width: min(Self.placeWidth, Self.width(place)), alignment: .trailing)
                                    .clipped()
                            }
                            Text(times[entry.id] ?? "").font(.orzenMeta).monospacedDigit()
                                .foregroundStyle(Color(Theme.t3)).lineLimit(1)
                                .frame(width: timeWidth, alignment: .trailing)
                        }
                        .padding(.horizontal, 10)
                        .frame(height: Theme.row)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(RowButtonStyle())
                    .transition(.handOff)
                }
            }
            // A conversation coming in or leaving fades where it is; the others slide to their places.
            .animation(.easeOut(duration: 0.2), value: entries.map(\.id))
        }
    }
}

/// The recent projects and the chats, the chosen one checked; a folder can be picked too.
private struct PlaceCard: View {
    /// The marks' column, the list's above it too.
    static var markWidth: CGFloat { (16 * Theme.fontScale).rounded() }
    var places: [String?]
    var chosen: String?
    var name: (String?) -> String
    /// A project's own mark, drawn in place of the folder, as the sidebar does.
    var mark: (String?) -> LogoMark?
    var pick: (String?) -> Void
    var choose: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            ForEach(places, id: \.self) { place in
                Button { pick(place) } label: {
                    row(icon: place == nil ? "bubble.left" : "folder", mark: mark(place),
                        title: name(place),
                        checked: place == chosen)
                }
                .buttonStyle(RowButtonStyle())
                .help(place ?? String(localized: "不选项目，在聊天文件夹里开始"))
                // Another machine's places: the old go first, quickly, and the new come in after,
                // so the two never stack up as the card changes height.
                .transition(.asymmetric(insertion: .opacity.animation(.easeOut(duration: 0.18).delay(0.07)),
                                        removal: .opacity.animation(.easeOut(duration: 0.08))))
            }
            Rectangle().fill(Color(Theme.line)).frame(height: 1).padding(.vertical, 4).padding(.horizontal, 10)
            Button(action: choose) { row(icon: StepSymbols.chooseFolder, title: String(localized: "选择文件夹…"), checked: false) }
                .buttonStyle(RowButtonStyle())
        }
        .padding(4)
        .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
        // Rows leaving as it shrinks stay inside it.
        .clipShape(RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
    }

    private func row(icon: String, mark: LogoMark? = nil, title: String, checked: Bool) -> some View {
        HStack(spacing: 10) {
            Group {
                if let mark { Image(nsImage: mark.template).renderingMode(.template) } else { Image(systemName: icon).font(.system(size: Theme.metaSize)) }
            }
            .foregroundStyle(Color(Theme.t3))
            .frame(width: Self.markWidth)
            Text(title)
                .font(.system(size: Theme.uiSize, weight: checked ? .medium : .regular))
                .foregroundStyle(Color(checked ? Theme.t1 : Theme.t2))
                .lineLimit(1)
            Spacer(minLength: 8)
            if checked {
                Image(systemName: "checkmark").font(.system(size: Theme.capSize, weight: .semibold)).foregroundStyle(Color(Theme.t2))
            }
        }
        .padding(.horizontal, 10)
        .frame(height: Theme.row)
        .contentShape(Rectangle())
    }
}

/// A row that tints under the pointer and dims a little while pressed.
private struct RowButtonStyle: ButtonStyle {
    @State private var hovering = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(Color(hovering ? Theme.sel : .clear), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .opacity(configuration.isPressed ? 0.7 : 1)
            .onHover { hovering = $0 }
            .animation(.easeOut(duration: 0.12), value: hovering)
    }
}

/// The mark, 一隙 (`OrZenMark`).
struct BrandMark: Shape {
    func path(in rect: CGRect) -> Path {
        var path = Path()
        for half in OrZenMark.halves(in: rect) { path.addPath(Path(half)) }
        return path
    }
}

/// The new page's parts from the top, centered in the whole area and never under the title over
/// it. A part that does not fit goes, the least needed first (the mark, then the overview, which
/// the sidebar repeats); each part is measured once, where trying each way to fit would lay the
/// page out again for each.
private struct PageStack: Layout {
    /// How much a part is needed: the lowest goes first.
    struct Part: LayoutValueKey { static let defaultValue = 2 }
    var spacing: CGFloat
    /// The title's row, over the top of the area.
    var clear: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? subviews.map { $0.sizeThatFits(.unspecified).width }.max() ?? 0
        let heights = subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }
        return CGSize(width: width, height: proposal.height ?? height(heights, shown: heights.map { $0 > 0 }) + 2 * clear)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let heights = subviews.map { $0.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil)).height }
        var shown = heights.map { $0 > 0 }
        // Room for the mark means clear of the title on both sides, so the page stays centered.
        for need in subviews.map({ $0[Part.self] }).sorted() where need < 2 {
            let margin = need == 0 ? 2 * clear : clear
            guard height(heights, shown: shown) + margin > bounds.height else { break }
            for index in subviews.indices where subviews[index][Part.self] == need { shown[index] = false }
        }
        let total = height(heights, shown: shown)
        var y = max(bounds.minY + clear, bounds.midY - total / 2)
        for index in subviews.indices {
            guard shown[index] else {
                subviews[index].place(at: CGPoint(x: bounds.midX, y: bounds.minY - 10_000), anchor: .top, proposal: .zero)
                continue
            }
            subviews[index].place(at: CGPoint(x: bounds.midX, y: y), anchor: .top,
                                  proposal: ProposedViewSize(width: bounds.width, height: heights[index]))
            y += heights[index] + spacing
        }
    }

    private func height(_ heights: [CGFloat], shown: [Bool]) -> CGFloat {
        let parts = zip(heights, shown).filter { $0.1 }.map(\.0)
        return parts.reduce(0, +) + spacing * CGFloat(max(0, parts.count - 1))
    }
}
