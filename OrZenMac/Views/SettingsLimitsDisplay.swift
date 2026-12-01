import OrZenKit
import SwiftUI

/// Which agents' usage rings show, and in what order: dragged into place, each switched on or off.
/// The Mac's sidebar foot and the phone's menu both follow it; every machine's Host keeps it.
struct LimitsDisplaySection: View {
    var app: AppModel
    /// The order while a row is carried, sent once it is put down.
    @State private var carried: [String]?
    @State private var dragged: String?
    @State private var dragStart = 0
    @State private var dragShift: CGFloat = 0

    private static let space = "limits-display"

    var body: some View {
        let agents = app.limitsAgents
        if !agents.isEmpty {
            let names = Dictionary(agents.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
            let order = carried ?? agents.map(\.id)
            SectionLabelText(text: String(localized: "用量圈"))
            SettingsCard {
                VStack(spacing: 0) {
                    ForEach(Array(order.enumerated()), id: \.element) { index, agent in
                        row(agent, name: names[agent] ?? agent, first: index == 0, order: order)
                    }
                }
                .coordinateSpace(name: Self.space)
            }
        }
    }

    private func row(_ agent: String, name: String, first: Bool, order: [String]) -> some View {
        let lifted = dragged == agent
        let display = app.limitsDisplay
        return HStack(spacing: 10) {
            Image(systemName: StepSymbols.reorder).font(.system(size: 11, weight: .medium)).foregroundStyle(Color(Theme.t3)).frame(width: 14)
            Text(verbatim: name).font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
            Spacer(minLength: 12)
            Toggle("", isOn: Binding(get: { display.shows(agent) }, set: { on in
                let hidden = display.hidden.filter { $0 != agent } + (on ? [] : [agent])
                app.changeLimitsDisplay(order: order, hidden: hidden)
            }))
            .toggleStyle(.switch).labelsHidden()
        }
        .padding(.horizontal, Theme.rowPad)
        .frame(height: Theme.settingsRow)
        .background {
            // Lifted, it covers the rows it passes over.
            if lifted {
                RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color(Theme.sheet))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color(Theme.pick)))
                    .shadow(color: .black.opacity(0.25), radius: 8, y: 2)
            }
        }
        .overlay(alignment: .top) { if !first && !lifted { SettingsLine() } }
        .contentShape(Rectangle())
        .offset(y: lifted ? dragShift : 0)
        .transaction { if lifted { $0.animation = nil } }
        .zIndex(lifted ? 1 : 0)
        .gesture(drag(agent, order: order))
        .accessibilityElement(children: .combine)
        .accessibilityActions {
            if let index = order.firstIndex(of: agent), index > 0 { Button("上移") { put(agent, at: index - 1, in: order, save: true) } }
            if let index = order.firstIndex(of: agent), index < order.count - 1 { Button("下移") { put(agent, at: index + 1, in: order, save: true) } }
        }
    }

    /// The row follows the pointer; the others make way as it passes half of one.
    private func drag(_ agent: String, order: [String]) -> some Gesture {
        DragGesture(minimumDistance: 3, coordinateSpace: .named(Self.space))
            .onChanged { value in
                var current = carried ?? order
                if dragged != agent {
                    dragged = agent
                    dragStart = current.firstIndex(of: agent) ?? 0
                    carried = current
                }
                let target = min(max(dragStart + Int((value.translation.height / Theme.settingsRow).rounded()), 0), current.count - 1)
                if current.firstIndex(of: agent) != target {
                    current = put(agent, at: target, in: current, save: false)
                }
                dragShift = value.translation.height - CGFloat(target - dragStart) * Theme.settingsRow
            }
            .onEnded { _ in
                if let carried, carried != app.limitsAgents.map(\.id) {
                    app.changeLimitsDisplay(order: carried, hidden: app.limitsDisplay.hidden)
                }
                withAnimation(.easeOut(duration: 0.15)) {
                    dragged = nil
                    dragShift = 0
                    carried = nil
                }
            }
    }

    @discardableResult
    private func put(_ agent: String, at target: Int, in order: [String], save: Bool) -> [String] {
        var next = order
        guard let from = next.firstIndex(of: agent) else { return order }
        next.move(fromOffsets: [from], toOffset: target > from ? target + 1 : target)
        if save {
            app.changeLimitsDisplay(order: next, hidden: app.limitsDisplay.hidden)
        } else {
            withAnimation(.easeOut(duration: 0.15)) { carried = next }
        }
        return next
    }
}
