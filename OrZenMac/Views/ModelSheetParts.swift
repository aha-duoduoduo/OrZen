import SwiftUI

// What the sheets that manage an agent's models share (Pi's providers, `SettingsPiModels.swift`;
// the models OrZen offers of OpenCode and DeepSeek, `SettingsModelChoice.swift`): the list, one
// model a row, dragged into order, and the way out.

/// One model as a row says it.
struct ModelRowText {
    var title: String
    var subtitle: String?
    var detail = ""
}

struct ModelSheetList<Item: Identifiable, Leading: View, Editor: View>: View where Item.ID == String {
    /// The ones shown, in order.
    var items: [Item]
    var loaded: Bool
    var isDefault: (Item) -> Bool
    var text: (Item) -> ModelRowText
    /// The model being edited, its editor beside its row.
    @Binding var editing: String?
    /// The row dragged or moved goes to this place among those shown.
    var move: (String, Int) -> Void
    var setDefault: (Item) -> Void
    /// Nil where a model cannot be taken out.
    var remove: ((Item) -> Void)?
    /// Before the name, such as a checkbox.
    @ViewBuilder var leading: (Item) -> Leading
    @ViewBuilder var editor: (Item) -> Editor
    @State private var hovered: String?
    @State private var dragged: String?
    @State private var dragStart = 0
    @State private var dragShift: CGFloat = 0

    private static var rowHeight: CGFloat { 44 }
    private static var space: String { "model-sheet" }

    var body: some View {
        ScrollView {
            // Lazy: a provider gateway offers hundreds.
            LazyVStack(spacing: 0) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    row(item, index: index)
                }
                if loaded && items.isEmpty {
                    Text("没有模型").font(.orzenUI).foregroundStyle(Color(Theme.t3)).frame(height: Self.rowHeight)
                }
            }
            .coordinateSpace(name: Self.space)
            .padding(.vertical, 4)
        }
        .frame(maxHeight: .infinity)
        .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay { if !loaded { ProgressView().controlSize(.small) } }
    }

    private func row(_ item: Item, index: Int) -> some View {
        let words = text(item)
        let lifted = dragged == item.id
        let chosen = isDefault(item)
        // Not while a row is carried: the pointer then passes over rows without meaning them.
        let acting = hovered == item.id && dragged == nil
        return HStack(spacing: 10) {
            Image(systemName: StepSymbols.reorder).font(.system(size: 11, weight: .medium)).foregroundStyle(Color(Theme.t3)).frame(width: 14)
            leading(item)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 8) {
                    Text(verbatim: words.title).font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                    if chosen { Text("默认").font(.orzenMeta).foregroundStyle(Color(Theme.t2)) }
                }
                if let subtitle = words.subtitle {
                    Text(verbatim: subtitle).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            // What can be done with a model shows on the one under the pointer, its details otherwise.
            ZStack(alignment: .trailing) {
                Text(verbatim: words.detail).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                    .opacity(acting ? 0 : 1)
                HStack(spacing: 10) {
                    Button("编辑") { editing = item.id }.buttonStyle(.plain).foregroundStyle(Color(Theme.t2))
                    if !chosen {
                        Button("设为默认") { setDefault(item) }.buttonStyle(.plain).foregroundStyle(Color(Theme.t2))
                    }
                    if let remove {
                        Button("移除") { remove(item) }.buttonStyle(.plain).foregroundStyle(Color(Theme.fail))
                    }
                }
                .font(.orzenMeta)
                .opacity(acting ? 1 : 0)
            }
        }
        .padding(.horizontal, 12)
        .frame(height: Self.rowHeight)
        .background {
            // Lifted, it covers the rows it passes over.
            if lifted {
                RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color(Theme.sheet))
                    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color(Theme.pick)))
                    .shadow(color: .black.opacity(0.25), radius: 8, y: 2)
            }
        }
        .overlay(alignment: .top) {
            if index > 0 && !lifted { Rectangle().fill(Color(Theme.line)).frame(height: 1).padding(.horizontal, 12) }
        }
        .contentShape(Rectangle())
        .offset(y: lifted ? dragShift : 0)
        // The row under the pointer goes to its new place at once, the shift keeping it there.
        .transaction { if lifted { $0.animation = nil } }
        .zIndex(lifted ? 1 : 0)
        .onHover { hovered = $0 ? item.id : (hovered == item.id ? nil : hovered) }
        .animation(.easeOut(duration: 0.12), value: hovered)
        .gesture(drag(item))
        .onTapGesture { editing = item.id }
        .popover(isPresented: Binding(get: { editing == item.id }, set: { if !$0 { editing = nil } }), arrowEdge: .trailing) {
            editor(item)
        }
        // Hidden until hovered, so offered to VoiceOver on the row itself.
        .accessibilityElement(children: .combine)
        .accessibilityActions {
            Button("编辑") { editing = item.id }
            if !chosen { Button("设为默认") { setDefault(item) } }
            if index > 0 { Button("上移") { move(item.id, index - 1) } }
            if index < items.count - 1 { Button("下移") { move(item.id, index + 1) } }
            if let remove { Button("移除") { remove(item) } }
        }
    }

    /// The row follows the pointer; the others make way as it passes half of one.
    private func drag(_ item: Item) -> some Gesture {
        DragGesture(minimumDistance: 3, coordinateSpace: .named(Self.space))
            .onChanged { value in
                if dragged != item.id {
                    dragged = item.id
                    dragStart = items.firstIndex { $0.id == item.id } ?? 0
                }
                let target = min(max(dragStart + Int((value.translation.height / Self.rowHeight).rounded()), 0), items.count - 1)
                if items.firstIndex(where: { $0.id == item.id }) != target { move(item.id, target) }
                dragShift = value.translation.height - CGFloat(target - dragStart) * Self.rowHeight
            }
            .onEnded { _ in
                withAnimation(.easeOut(duration: 0.15)) {
                    dragged = nil
                    dragShift = 0
                }
            }
    }
}

extension Array where Element: Identifiable {
    /// Moves one to the place another holds now: what a row dragged among those shown does to the
    /// whole list, shown in part or not.
    mutating func move(_ id: Element.ID, to target: Element.ID) {
        guard let from = firstIndex(where: { $0.id == id }), let to = firstIndex(where: { $0.id == target }), from != to else { return }
        move(fromOffsets: [from], toOffset: to > from ? to + 1 : to)
    }
}

/// Cancel and save, with what went wrong.
struct ModelSheetFooter: View {
    var error: String?
    var saving: Bool
    var canSave: Bool
    var cancel: () -> Void
    var save: () async -> Void

    var body: some View {
        HStack(spacing: 8) {
            if let error {
                Text(verbatim: error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).lineLimit(3)
            }
            Spacer()
            CardButton(title: String(localized: "取消"), style: .soft, shortcut: .cancelAction) { cancel() }
            CardButton(title: saving ? String(localized: "正在保存…") : String(localized: "保存"), style: .solid, shortcut: .defaultAction) {
                Task { await save() }
            }
            .disabled(saving || !canSave)
        }
    }
}
