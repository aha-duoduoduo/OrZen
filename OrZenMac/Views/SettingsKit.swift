import OrZenKit
import SwiftUI

// The settings' parts, one set for every page: a group's
// name over a card, rows on the card with a faint line between them from the words on, one way
// to open a row, one hover. The values are the main window's (Theme), so the pages read as it does.

/// Rows on a raised card: the design's settings card.
struct SettingsCard<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        VStack(spacing: 0) { content }
            .background(Color(Theme.settingsCard), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            // What opens inside grows into view with the card, not over what is under it.
            .clipShape(RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
    }
}

/// The line between a card's rows: faint, from the words on to the card's edge, as the request
/// cards' choices and the phone's settings have it.
struct SettingsLine: View {
    var inset = Theme.rowPad

    var body: some View {
        Rectangle().fill(Color(Theme.rowLine)).frame(height: 1).padding(.leading, inset)
    }
}

/// A row: its name and an optional line under it saying what it does or how it stands, and what
/// it controls on the right.
struct SettingsRow<Trailing: View>: View {
    var title: String
    var detail: String?
    var first = false
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(spacing: 12) {
            SettingsWords(title: title, detail: detail)
            Spacer(minLength: 12)
            trailing
        }
        .padding(.horizontal, Theme.rowPad)
        .padding(.vertical, 10)
        .frame(minHeight: Theme.settingsRow)
        .overlay(alignment: .top) { if !first { SettingsLine() } }
    }
}

extension SettingsRow where Trailing == EmptyView {
    init(title: String, detail: String? = nil, first: Bool = false) {
        self.init(title: title, detail: detail, first: first) { EmptyView() }
    }
}

/// A row's words: its name, and a quiet line under it.
struct SettingsWords: View {
    var title: String
    var detail: String?
    var detailColor = Theme.t3

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.orzenUI).foregroundStyle(Color(Theme.t1))
            if let detail, !detail.isEmpty {
                Text(detail).font(.orzenMeta).foregroundStyle(Color(detailColor)).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// A group's name, on the rows' words' edge, with what acts on the whole group at its right.
struct SettingsGroupLabel<Trailing: View>: View {
    var text: String
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Text(text).font(.system(size: Theme.metaSize, weight: .semibold)).foregroundStyle(Color(Theme.t3))
            Spacer(minLength: 8)
            trailing
        }
        .padding(.top, 14)
        .padding(.horizontal, Theme.rowPad)
    }
}

extension SettingsGroupLabel where Trailing == EmptyView {
    init(_ text: String) { self.init(text: text) { EmptyView() } }
}

/// Kept for the pages that name it so: a group's name with nothing beside it.
struct SectionLabelText: View {
    var text: String
    var body: some View { SettingsGroupLabel(text) }
}

/// The one way a row opens: a chevron at its end that turns down.
struct SettingsChevron: View {
    var open = false

    var body: some View {
        Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Color(Theme.t3))
            .rotationEffect(.degrees(open ? 90 : 0))
            .frame(width: 12)
    }
}

/// What a row opens to: its own rows, in from the row's words.
struct SettingsOpened<Content: View>: View {
    var indent = Theme.rowPad
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .padding(EdgeInsets(top: 0, leading: indent, bottom: 10, trailing: 0))
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A part's name inside what a row opens to.
struct SettingsSubLabel: View {
    var text: String

    var body: some View {
        Text(text).font(.system(size: Theme.capSize, weight: .semibold)).foregroundStyle(Color(Theme.t3))
            .padding(EdgeInsets(top: 12, leading: Theme.rowPad, bottom: 2, trailing: 0))
    }
}

/// Words under a card, for what its rows' own lines do not say.
struct SettingsNote: View {
    var text: String
    /// An error's words are in the failure's color.
    var color = Theme.t3

    var body: some View {
        Text(text).font(.orzenMeta).foregroundStyle(Color(color))
            .padding(.horizontal, Theme.rowPad)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// What a page or a card shows while it has nothing to list: a small spinner while it is still
/// being read, else words saying why it is empty.
struct SettingsPlaceholder: View {
    var text: String
    var loading = false

    var body: some View {
        HStack(spacing: 8) {
            if loading {
                ProgressView().controlSize(.small)
                Text("正在读取…")
            } else {
                Text(text)
            }
        }
        .font(.orzenMeta).foregroundStyle(Color(Theme.t3))
        .padding(EdgeInsets(top: 10, leading: Theme.rowPad, bottom: 10, trailing: Theme.rowPad))
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A row that does something when clicked: the pointer's fill under it, as a list row has.
struct SettingsHover: ViewModifier {
    @State private var hovered = false

    func body(content: Content) -> some View {
        content
            .background(hovered ? Color(Theme.hover) : .clear)
            .onHover { hovered = $0 }
            .animation(.easeOut(duration: 0.12), value: hovered)
    }
}

extension View {
    func settingsHover() -> some View { modifier(SettingsHover()) }
}

/// A machine's state as a dot: answering in the read text's white, on its way breathing in gray,
/// away a dim gray, failed in red; color is kept for what waits for the user.
struct MachineDot: View {
    var state: ConnectionState
    @Environment(\.accessibilityReduceMotion) private var still
    @State private var dim = false

    var body: some View {
        switch state {
        case .connected: dot(Theme.t1)
        case .failed: dot(Theme.fail)
        // Filled, as every machine's dot: a hollow one is a conversation's unread mark. Connecting
        // breathes, as a conversation's dot does while it runs.
        case .connecting:
            dot(Theme.t3).opacity(dim && !still ? 0.35 : 1)
                .onAppear { withAnimation(.easeInOut(duration: 1.2).repeatForever()) { dim = true } }
                .onDisappear { dim = false }
        case .idle: dot(Theme.t3).opacity(0.5)
        }
    }

    private func dot(_ color: NSColor) -> some View {
        Circle().fill(Color(color)).frame(width: 7, height: 7)
    }
}

/// How much is left, or a share: one bar for both, 4 points high, the fill in the quiet text's gray.
struct ShareBar: View {
    var fraction: Double
    var color = Theme.t2
    var width: CGFloat = 96

    var body: some View {
        Capsule().fill(Color(Theme.sel)).frame(width: width, height: 4)
            .overlay(alignment: .leading) { Capsule().fill(Color(color)).frame(width: max(2, width * min(1, max(0, fraction))), height: 4) }
    }
}

/// A choice among more than three, as the settings draw it: the chosen one's name and the menu's
/// arrows, no frame, as the rows' other values have none. The name is drawn here: the system's own
/// pop-up button keeps its size whatever the text size.
struct SettingsMenu<ID: Hashable>: View {
    struct Option: Identifiable {
        var id: ID
        var title: String
        var icon: NSImage?
        /// The title its neighbors stand under in the menu, such as a model's agent.
        var group: String?
    }

    var options: [Option]
    var chosen: ID
    var pick: (ID) -> Void

    var body: some View {
        let current = options.first { $0.id == chosen }
        Menu {
            ForEach(Array(options.enumerated()), id: \.element.id) { index, option in
                if let group = option.group, index == 0 || options[index - 1].group != group {
                    if index > 0 { Divider() }
                    Text(verbatim: group)
                }
                Toggle(isOn: Binding(get: { option.id == chosen }, set: { if $0 { pick(option.id) } })) {
                    if let icon = option.icon {
                        Label { Text(verbatim: option.title) } icon: { Image(nsImage: icon).renderingMode(.original) }
                    } else {
                        Text(verbatim: option.title)
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                if let icon = current?.icon { Image(nsImage: icon).renderingMode(.original).accessibilityHidden(true) }
                Text(verbatim: current?.title ?? "").font(.orzenUI)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 10 * Theme.fontScale, weight: .medium)).accessibilityHidden(true)
            }
            .foregroundStyle(Color(Theme.t2))
            .padding(.trailing, 5)
            .contentShape(Rectangle())
        }
        .menuStyle(.button).buttonStyle(.plain).menuIndicator(.hidden).fixedSize()
        .accessibilityValue(Text(verbatim: current?.title ?? ""))
    }
}
