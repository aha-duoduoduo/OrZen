import SwiftUI

/// One of a few, on a quiet track, the chosen one raised and sliding to the next: which machine a
/// conversation starts on, which machine's settings, which agent's sessions.
struct CapsuleChoice<ID: Hashable>: View {
    struct Option: Identifiable {
        /// A mark before the title: a machine's, as the sidebar has it.
        enum Icon { case glyph(Glyph), symbol(String) }
        var id: ID
        var title: String
        var icon: Icon?
        /// Out of reach for now (a machine not connected): still chosen if picked.
        var dimmed = false
        var help: String?
    }

    var options: [Option]
    var chosen: ID
    /// Small and without a track, as tabs over a list.
    var compact = false
    var pick: (ID) -> Void
    @Namespace private var track

    var body: some View {
        HStack(spacing: 2) {
            ForEach(options) { option in
                let picked = option.id == chosen
                Button { pick(option.id) } label: {
                    HStack(spacing: 5) {
                        switch option.icon {
                        case .glyph(let glyph): GlyphIcon(glyph: glyph, size: 12)
                        case .symbol(let name): Image(systemName: name).font(.system(size: 10)).foregroundStyle(Color(Theme.t3))
                        case nil: EmptyView()
                        }
                        Text(verbatim: option.title)
                            .font(.system(size: Theme.metaSize, weight: picked ? .medium : .regular))
                            .foregroundStyle(Color(picked ? Theme.t1 : Theme.t2))
                    }
                        .padding(.horizontal, compact ? 10 : 12)
                        .frame(height: compact ? CapsuleHeight.compact : CapsuleHeight.regular)
                        .background {
                            if picked { Capsule().fill(Color(Theme.pick)).matchedGeometryEffect(id: "picked", in: track) }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .opacity(option.dimmed ? 0.5 : 1)
                .help(option.help ?? "")
                .accessibilityAddTraits(picked ? .isSelected : [])
            }
        }
        .padding(compact ? 0 : 3)
        .background(compact ? Color.clear : Color(Theme.raise), in: Capsule())
        .animation(.spring(response: 0.28, dampingFraction: 0.86), value: chosen)
    }
}

/// A choice's height: a line of tabs over a list, or a choice on its track.
enum CapsuleHeight {
    static var compact: CGFloat { max(22, Theme.metaLine + 4) }
    static var regular: CGFloat { max(26, Theme.metaLine + 8) }
}

extension CapsuleChoice.Option where ID == String {
    /// A machine, with the sidebar's mark for it.
    @MainActor static func machine(_ host: HostModel, help: String? = nil) -> Self {
        .init(id: host.id, title: host.name, icon: host.machineSymbol == "laptopcomputer" ? .glyph(.laptop) : .symbol(host.machineSymbol),
              dimmed: host.isOffline, help: help)
    }
}
