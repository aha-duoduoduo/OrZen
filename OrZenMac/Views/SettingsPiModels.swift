import OrZenKit
import SwiftUI

private struct PiModels: Decodable, Sendable {
    var models: [PiModel]
}

/// A provider: its name, its models, their order and settings, and the one Pi starts with. Saved,
/// the change goes to every machine whose copy of the provider is the same as `source`'s.
struct PiModelsSheet: View {
    var provider: String
    var source: HostModel
    var targets: [HostModel]
    var app: AppModel
    var saved: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var models: [PiModel] = []
    @State private var original: [String] = []
    /// Each model as it was loaded or added, to send only what was changed of it.
    @State private var baseline: [String: PiModel] = [:]
    @State private var editing: String?
    @State private var preferred: String?
    @State private var originalPreferred: String?
    @State private var loaded = false
    @State private var adding = false
    @State private var saving = false
    @State private var error: String?
    @State private var hovered: String?
    @State private var dragged: String?
    @State private var dragStart = 0
    @State private var dragShift: CGFloat = 0

    private static let rowHeight: CGFloat = 44
    private static let space = "pi-models"

    private var newName: String { name.trimmingCharacters(in: .whitespaces) }

    private var edits: [String: JSONValue] {
        models.reduce(into: [:]) { edits, model in
            guard let base = baseline[model.id] else { return }
            let changes = model.changes(from: base)
            if !changes.isEmpty { edits[model.id] = .object(changes) }
        }
    }

    private var changed: Bool {
        models.map(\.id) != original || preferred != originalPreferred || newName != provider || !edits.isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("模型提供方").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
                Spacer()
                CardButton(title: String(localized: "添加模型"), style: .soft, small: true) { adding = true }
                    .disabled(!loaded)
                    .popover(isPresented: $adding, arrowEdge: .bottom) {
                        PiAddModels(provider: provider, source: source, present: Set(models.map(\.id))) { model in
                            baseline[model.id] = model
                            withAnimation(.easeOut(duration: 0.15)) { models.append(model) }
                        }
                    }
            }
            VStack(alignment: .leading, spacing: 6) {
                TextField("", text: $name).textFieldStyle(.plain).inputBox(String(localized: "名称"), empty: name.isEmpty)
                Text("改动写到 \(targets.map(\.name).joined(separator: String(localized: "、")))").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
            }
            list
            footer
        }
        .sheetSurface()
        .frame(width: 600, height: 520)
        .task { await load() }
    }

    private var list: some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(Array(models.enumerated()), id: \.element.id) { index, model in
                    row(model, first: index == 0)
                }
                if loaded && models.isEmpty {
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

    private func row(_ model: PiModel, first: Bool) -> some View {
        let lifted = dragged == model.id
        let isDefault = preferred == model.id
        // Not while a row is carried: the pointer then passes over rows without meaning them.
        let acting = hovered == model.id && dragged == nil
        return HStack(spacing: 10) {
            Image(systemName: StepSymbols.reorder).font(.system(size: 11, weight: .medium)).foregroundStyle(Color(Theme.t3)).frame(width: 14)
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 8) {
                    Text(verbatim: model.name).font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                    if isDefault { Text("默认").font(.orzenMeta).foregroundStyle(Color(Theme.t2)) }
                }
                if model.name != model.id {
                    Text(verbatim: model.id).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            // What can be done with a model shows on the one under the pointer, its details otherwise.
            ZStack(alignment: .trailing) {
                Text(verbatim: model.detail).font(.orzenMeta).foregroundStyle(Color(Theme.t3)).lineLimit(1)
                    .opacity(acting ? 0 : 1)
                HStack(spacing: 10) {
                    Button("编辑") { editing = model.id }.buttonStyle(.plain).foregroundStyle(Color(Theme.t2))
                    if !isDefault {
                        Button("设为默认") { preferred = model.id }.buttonStyle(.plain).foregroundStyle(Color(Theme.t2))
                    }
                    Button("移除") { remove(model) }.buttonStyle(.plain).foregroundStyle(Color(Theme.fail))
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
            if !first && !lifted { Rectangle().fill(Color(Theme.line)).frame(height: 1).padding(.horizontal, 12) }
        }
        .contentShape(Rectangle())
        .offset(y: lifted ? dragShift : 0)
        // The row under the pointer goes to its new place at once, the shift keeping it there.
        .transaction { if lifted { $0.animation = nil } }
        .zIndex(lifted ? 1 : 0)
        .onHover { hovered = $0 ? model.id : (hovered == model.id ? nil : hovered) }
        .animation(.easeOut(duration: 0.12), value: hovered)
        .gesture(drag(model))
        .onTapGesture { editing = model.id }
        .popover(isPresented: Binding(get: { editing == model.id }, set: { if !$0 { editing = nil } }), arrowEdge: .trailing) {
            if let index = models.firstIndex(where: { $0.id == model.id }) { PiModelEditor(model: $models[index]) }
        }
        // Hidden until hovered, so offered to VoiceOver on the row itself.
        .accessibilityElement(children: .combine)
        .accessibilityActions {
            Button("编辑") { editing = model.id }
            if !isDefault { Button("设为默认") { preferred = model.id } }
            if let index = models.firstIndex(where: { $0.id == model.id }), index > 0 { Button("上移") { move(model, to: index - 1) } }
            if let index = models.firstIndex(where: { $0.id == model.id }), index < models.count - 1 { Button("下移") { move(model, to: index + 1) } }
            Button("移除") { remove(model) }
        }
    }

    /// The row follows the pointer; the others make way as it passes half of one.
    private func drag(_ model: PiModel) -> some Gesture {
        DragGesture(minimumDistance: 3, coordinateSpace: .named(Self.space))
            .onChanged { value in
                if dragged != model.id {
                    dragged = model.id
                    dragStart = models.firstIndex { $0.id == model.id } ?? 0
                }
                let target = min(max(dragStart + Int((value.translation.height / Self.rowHeight).rounded()), 0), models.count - 1)
                if models.firstIndex(where: { $0.id == model.id }) != target { move(model, to: target) }
                dragShift = value.translation.height - CGFloat(target - dragStart) * Self.rowHeight
            }
            .onEnded { _ in
                withAnimation(.easeOut(duration: 0.15)) {
                    dragged = nil
                    dragShift = 0
                }
            }
    }

    private func move(_ model: PiModel, to target: Int) {
        guard let from = models.firstIndex(where: { $0.id == model.id }) else { return }
        withAnimation(.easeOut(duration: 0.15)) {
            models.move(fromOffsets: [from], toOffset: target > from ? target + 1 : target)
        }
    }

    private func remove(_ model: PiModel) {
        withAnimation(.easeOut(duration: 0.15)) { models.removeAll { $0.id == model.id } }
        if preferred == model.id { preferred = nil }
    }

    private var footer: some View {
        HStack(spacing: 8) {
            if let error {
                Text(verbatim: error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).lineLimit(3)
            }
            Spacer()
            CardButton(title: String(localized: "取消"), style: .soft, shortcut: .cancelAction) { dismiss() }
            CardButton(title: saving ? String(localized: "正在保存…") : String(localized: "保存"), style: .solid, shortcut: .defaultAction) {
                Task { await save() }
            }
            .disabled(saving || !loaded || !changed || newName.isEmpty)
        }
    }

    private func load() async {
        do {
            let answer: PiModels = try await source.request("pi-config.models", ["name": .string(provider)])
            name = provider
            models = answer.models
            original = answer.models.map(\.id)
            baseline = Dictionary(uniqueKeysWithValues: answer.models.map { ($0.id, $0) })
            // The one Pi starts with, when it is this provider's.
            let starting = source.agent("pi")?.models.first { $0.default == true }?.id
            preferred = starting.flatMap { $0.hasPrefix(provider + "/") ? String($0.dropFirst(provider.count + 1)) : nil }
            originalPreferred = preferred
        } catch {
            self.error = error.localizedDescription
        }
        loaded = true
    }

    /// On each machine, the new name first, then the models as one change, then the default; a
    /// machine that fails says so. The next conversation's model here follows the new name.
    private func save() async {
        saving = true
        defer { saving = false }
        error = nil
        let renaming = newName != provider
        let ids = models.map(\.id)
        let added = Dictionary(uniqueKeysWithValues: models.compactMap { model in model.entry.map { (model.id, JSONValue.string($0)) } })
        let edits = edits
        var failed: [String] = []
        for host in targets {
            do {
                if renaming {
                    let _: JSONValue = try await host.request("pi-config.renameProvider", ["name": .string(provider), "to": .string(newName)])
                }
                if ids != original || !edits.isEmpty {
                    let _: JSONValue = try await host.request("pi-config.setModels", [
                        "name": .string(newName), "models": .array(ids.map { .string($0) }), "added": .object(added), "changes": .object(edits)
                    ])
                }
                if let preferred, preferred != originalPreferred {
                    let _: JSONValue = try await host.request("pi-config.setDefault", ["model": .string("\(newName)/\(preferred)")])
                }
            } catch {
                failed.append(String(localized: "\(host.name)：\(error.localizedDescription)"))
            }
            host.refreshAgents()
        }
        if renaming, targets.contains(where: { $0.id == app.draft.host }), let model = app.draft.model, model.hasPrefix(provider + "/") {
            app.draft.model = newName + model.dropFirst(provider.count)
        }
        saved()
        if failed.isEmpty { dismiss() } else { error = failed.joined(separator: "\n") }
    }
}
