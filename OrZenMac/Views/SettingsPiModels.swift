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
        ModelSheetList(items: models, loaded: loaded, isDefault: { preferred == $0.id },
                       text: { ModelRowText(title: $0.name, subtitle: $0.name == $0.id ? nil : $0.id, detail: $0.detail) },
                       editing: $editing, move: move, setDefault: { preferred = $0.id }, remove: remove) { _ in
            EmptyView()
        } editor: { model in
            if let index = models.firstIndex(where: { $0.id == model.id }) { PiModelEditor(model: $models[index]) }
        }
    }

    private func move(_ id: String, to target: Int) {
        guard models.indices.contains(target) else { return }
        withAnimation(.easeOut(duration: 0.15)) { models.move(id, to: models[target].id) }
    }

    private func remove(_ model: PiModel) {
        withAnimation(.easeOut(duration: 0.15)) { models.removeAll { $0.id == model.id } }
        if preferred == model.id { preferred = nil }
    }

    private var footer: some View {
        ModelSheetFooter(error: error, saving: saving, canSave: loaded && changed && !newName.isEmpty, cancel: { dismiss() }, save: save)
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
