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
    @AppStorage("orzen.newPage.tab") private var tab = "now"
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
            VStack(alignment: .leading, spacing: 8) {
                if app.hosts.count > 1 {
                    CapsuleChoice(options: app.hosts.map { host in
                        .machine(host, help: host.isConnected ? host.routeLabel : String(localized: "连不上这台主机"))
                    }, chosen: app.draft.host, compact: true, wraps: true) { host in
                        // Machines list unlike numbers of places: the page grows or shrinks into
                        // its new height, rows fading in and out, rather than jumping there.
                        withAnimation(.easeOut(duration: 0.25)) { app.newConversation(host: host, cwd: .some(nil)) }
                    }
                    .padding(.leading, Self.tabInset)
                }
                PlaceCard(places: NewPagePicks.places(app), chosen: app.draft.cwd, name: { app.host(app.draft.host)?.placeName($0) ?? HostModel.placeName($0) },
                          mark: { place in place.flatMap { place in app.host(app.draft.host).flatMap { ProjectIcons.shared.mark(host: $0, cwd: place) } } }) {
                    app.choosePlace($0)
                } choose: { chooseFolder() }
            }
        }
        .frame(width: (400 * (1 + (Theme.fontScale - 1) * 0.5)).rounded())
        .opacity(ui.choosingFolder != nil || ui.paletteOpen ? 0 : 1)
        .animation(.easeOut(duration: Theme.quickDuration), value: ui.choosingFolder != nil || ui.paletteOpen)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.bottom, 96)
        .task(id: app.hosts.filter(\.isConnected).map(\.id)) { await loadUsage() }
    }

    @ViewBuilder private var overview: some View {
        let now = NewPagePicks.active(app)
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
    /// are passed over. A machine connecting asks again, and the asking it ends leaves what is
    /// shown to the new one rather than taking it away.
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
        if found.isEmpty, !Task.isCancelled {
            withAnimation(.easeOut(duration: 0.2)) {
                usage = nil
                usageLoaded = true
            }
        }
    }

    /// The calendar here is as many weeks as fit the card at the settings' largest square, about
    /// five months; older days are left to the settings, so the squares do not shrink to reach them.
    private static let calendarWeeks = 20
    private static let calendarHeight: CGFloat = 7 * 14 + 6 * 3 + 20 + 16

    private static func recent(_ days: [UsageSummary.Day]) -> [UsageSummary.Day] {
        let calendar = UsageCalendar.calendar
        guard let week = calendar.dateInterval(of: .weekOfYear, for: .now)?.start,
              let start = calendar.date(byAdding: .weekOfYear, value: -(calendarWeeks - 1), to: week) else { return days }
        let first = UsageCalendar.dayFormat(calendar.timeZone).string(from: start)
        return days.filter { $0.date >= first && $0.tokens > 0 }
    }

    private static let tabInset: CGFloat = 6

    private func chooseFolder() {
        FolderChoice.ask(ui, host: app.draft.host, start: app.draft.cwd) { [app] path in app.choosePlace(path) }
    }
}

/// Conversations that need a look, a line each: state, title, and where it is, unless that is
/// the same for all, said once on the header line above.
private struct NowList: View {
    var entries: [NewPagePicks.Active]
    var open: (NewPagePicks.Active) -> Void
    private static var placeWidth: CGFloat { (110 * Theme.fontScale).rounded() }

    private static func width(_ text: String, font: NSFont = Theme.meta()) -> CGFloat {
        ceil((text as NSString).size(withAttributes: [.font: font]).width) + 1
    }
    private static var timeFont: NSFont { .monospacedDigitSystemFont(ofSize: Theme.metaSize, weight: .regular) }

    /// Another machine and the project there; the machine alone when both do not fit, as that is
    /// what the place chosen below does not say.
    private static func place(_ entry: NewPagePicks.Active) -> String {
        guard let machine = entry.machine else { return entry.place }
        let both = entry.place.isEmpty ? machine : machine + " · " + entry.place
        return width(both) > placeWidth ? machine : both
    }

    var body: some View {
        TimelineView(.everyMinute) { context in
            let now = TimeText.minute(context.date)
            let times = Dictionary(entries.map { ($0.id, TimeText.ago($0.activityAt, now: now)) }) { first, _ in first }
            let timeWidth = times.values.map { Self.width($0, font: Self.timeFont) }.max() ?? 0
            VStack(alignment: .leading, spacing: 0) {
                ForEach(entries) { entry in
                    Button { open(entry) } label: {
                        HStack(spacing: 10) {
                            StateDotIcon(glyph: entry.glyph, size: Theme.iconSize).frame(width: PlaceCard.markWidth)
                            Text(entry.title)
                                .font(.orzenUI)
                                .foregroundStyle(Color(Theme.t1))
                                .lineLimit(1)
                                .padding(.trailing, 4)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            let place = Self.place(entry)
                            if !place.isEmpty {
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
            .animation(.easeOut(duration: 0.2), value: entries.map(\.id))
        }
    }
}

private struct PlaceCard: View {
    static var markWidth: CGFloat { (16 * Theme.fontScale).rounded() }
    var places: [String?]
    var chosen: String?
    var name: (String?) -> String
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
                Image(systemName: StepSymbols.chosen).font(.system(size: Theme.capSize, weight: .semibold)).foregroundStyle(Color(Theme.t2))
            }
        }
        .padding(.horizontal, 10)
        .frame(height: Theme.row)
        .contentShape(Rectangle())
    }
}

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
    struct Part: LayoutValueKey { static let defaultValue = 2 }
    var spacing: CGFloat
    var clear: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? subviews.map { $0.sizeThatFits(.unspecified).width }.max() ?? 0
        let heights = subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height }
        return CGSize(width: width, height: proposal.height ?? height(heights, shown: heights.map { $0 > 0 }) + 2 * clear)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let heights = subviews.map { $0.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil)).height }
        var shown = heights.map { $0 > 0 }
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
