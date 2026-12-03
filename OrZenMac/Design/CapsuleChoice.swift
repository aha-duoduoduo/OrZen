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
    /// Into further lines when one is not wide enough, as the machines a new conversation may
    /// start on, of which an owner may have many.
    var wraps = false
    var pick: (ID) -> Void
    @Namespace private var track

    var body: some View {
        let lines = wraps ? AnyLayout(WrapLines(spacing: 2, lineSpacing: 4)) : AnyLayout(HStackLayout(spacing: 2))
        lines {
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
                            .lineLimit(1)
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

/// Options from the leading edge, each as wide as it would be, a line going on in the next where
/// the room ends; one wider than the room on a line of its own, its words cut short.
private struct WrapLines: Layout {
    var spacing: CGFloat
    var lineSpacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let frames = frames(subviews, room: proposal.width ?? .infinity)
        return CGSize(width: frames.map(\.maxX).max() ?? 0, height: frames.map(\.maxY).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (subview, frame) in zip(subviews, frames(subviews, room: bounds.width)) {
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), proposal: ProposedViewSize(frame.size))
        }
    }

    private func frames(_ subviews: Subviews, room: CGFloat) -> [CGRect] {
        var frames: [CGRect] = []
        var x: CGFloat = 0, y: CGFloat = 0, line: CGFloat = 0
        for subview in subviews {
            var size = subview.sizeThatFits(.unspecified)
            size.width = min(size.width, room)
            if x > 0, x + size.width > room {
                x = 0
                y += line + lineSpacing
                line = 0
            }
            frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
            x += size.width + spacing
            line = max(line, size.height)
        }
        return frames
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
