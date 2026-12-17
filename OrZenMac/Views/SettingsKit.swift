import OrZenKit
import SwiftUI

struct SettingsCard<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        VStack(spacing: 0) { content }
            .background(Color(Theme.settingsCard), in: RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: Theme.cardRadius, style: .continuous))
    }
}

struct SettingsLine: View {
    var inset = Theme.rowPad

    var body: some View {
        Rectangle().fill(Color(Theme.rowLine)).frame(height: 1).padding(.leading, inset)
    }
}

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

struct SectionLabelText: View {
    var text: String
    var body: some View { SettingsGroupLabel(text) }
}

struct SettingsChevron: View {
    var open = false

    var body: some View {
        Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)).foregroundStyle(Color(Theme.t3))
            .rotationEffect(.degrees(open ? 90 : 0))
            .frame(width: 12)
    }
}

struct SettingsOpened<Content: View>: View {
    var indent = Theme.rowPad
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .padding(EdgeInsets(top: 0, leading: indent, bottom: 10, trailing: 0))
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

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
    var color = Theme.t3

    var body: some View {
        Text(text).font(.orzenMeta).foregroundStyle(Color(color))
            .padding(.horizontal, Theme.rowPad)
            .fixedSize(horizontal: false, vertical: true)
    }
}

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

struct ShareBar: View {
    var fraction: Double
    var color = Theme.t2
    var width: CGFloat = 96

    var body: some View {
        Capsule().fill(Color(Theme.sel)).frame(width: width, height: 4)
            .overlay(alignment: .leading) { Capsule().fill(Color(color)).frame(width: max(2, width * min(1, max(0, fraction))), height: 4) }
    }
}

extension View {
    func settingsMenu() -> some View {
        labelsHidden().fixedSize().buttonStyle(.borderless).modifier(MenuTextSize())
    }
}

/// A menu follows the text size whole: the system draws its text at a size of its own, which
/// neither a font nor a control size changes, so away from 100% it is drawn larger or smaller and
/// takes the room it then needs.
private struct MenuTextSize: ViewModifier {
    func body(content: Content) -> some View {
        let scale = Theme.fontScale
        if scale == 1 {
            content
        } else {
            ScaledRoom(scale: scale) { content.scaleEffect(scale) }
        }
    }
}

private struct ScaledRoom: Layout {
    let scale: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let size = subviews.first?.sizeThatFits(.unspecified) else { return .zero }
        return CGSize(width: size.width * scale, height: size.height * scale)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: CGPoint(x: bounds.midX, y: bounds.midY), anchor: .center, proposal: .unspecified)
    }
}
