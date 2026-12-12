import OrZenKit
import SwiftUI

/// All of an agent's models on a machine, the ones offered and the others (`agents.models`).
private struct ChoiceList: Decodable, Sendable {
    var models: [ChoiceModel]
    /// The one a conversation runs when none is chosen.
    var `default`: String?
    /// The one the user made the default, offered or not.
    var chosenDefault: String?
}

struct ChoiceModel: Decodable, Sendable, Identifiable, Equatable {
    var id: String
    /// The agent's own name for it.
    var name: String
    var alias: String?
    var shown: Bool

    var title: String { alias ?? name }

    /// Its id as people read it: DeepSeek Harness writes provider and model as a JSON pair.
    var readableId: String {
        guard id.hasPrefix("["), let parts = try? JSONDecoder().decode([String].self, from: Data(id.utf8)) else { return id }
        return parts.joined(separator: "/")
    }
}

/// Which of an agent's models OrZen offers on your devices, under which names and in which order,
/// and the default. Saved on every machine that has the agent; its own files are left as they are.
struct ModelChoiceSheet: View {
    var agent: AgentInfo
    /// The machines that have the agent, the one the page shows first.
    var targets: [HostModel]
    @Environment(\.dismiss) private var dismiss
    @State private var models: [ChoiceModel] = []
    @State private var original: [ChoiceModel] = []
    @State private var preferred: String?
    @State private var originalPreferred: String?
    @State private var effective: String?
    @State private var query = ""
    @State private var editing: String?
    @State private var loaded = false
    @State private var saving = false
    @State private var error: String?

    private var typed: String { query.trimmingCharacters(in: .whitespaces) }

    private var listed: [ChoiceModel] {
        guard !typed.isEmpty else { return models }
        return models.filter { model in
            [model.title, model.name, model.readableId].contains { $0.localizedCaseInsensitiveContains(typed) }
        }
    }

    private var checked: Int { models.count { $0.shown } }
    private var changed: Bool { models != original || preferred != originalPreferred }

    /// As the Host decides it: the chosen default while checked, else the one it was, else the
    /// first checked; none where the agent's own stays in charge.
    private var defaultId: String? {
        let shown = models.filter(\.shown)
        for id in [preferred, effective] {
            if let id, shown.contains(where: { $0.id == id }) { return id }
        }
        return effective != nil || shown.count < models.count ? shown.first?.id : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline) {
                Text("\(agent.name) 的模型").font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
                Spacer()
                if loaded {
                    Text(verbatim: "\(checked) / \(models.count)")
                        .font(.system(size: Theme.metaSize).monospacedDigit()).foregroundStyle(Color(Theme.t3))
                }
            }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    TextField("", text: $query).textFieldStyle(.plain).inputBox(String(localized: "搜索"), empty: query.isEmpty)
                    CardButton(title: String(localized: "全选"), style: .soft) { check(true) }
                    CardButton(title: String(localized: "全不选"), style: .soft) { check(false) }
                }
                .disabled(!loaded)
                Text("改动写到 \(targets.map(\.name).joined(separator: String(localized: "、")))").font(.orzenMeta).foregroundStyle(Color(Theme.t3))
            }
            ModelSheetList(items: listed, loaded: loaded, isDefault: { $0.id == defaultId }, text: text,
                           editing: $editing, move: move, setDefault: makeDefault) { model in
                Toggle(isOn: shown(model.id)) { EmptyView() }
                    .toggleStyle(CheckToggleStyle())
            } editor: { model in
                ChoiceNameEditor(name: model.name, alias: alias(model.id))
            }
            ModelSheetFooter(error: error, saving: saving, canSave: loaded && changed && checked > 0, cancel: { dismiss() }, save: save)
        }
        .sheetSurface()
        .frame(width: 600, height: 560)
        .task { await load() }
    }

    private func text(_ model: ChoiceModel) -> ModelRowText {
        let id = model.readableId
        return ModelRowText(title: model.title, subtitle: id == model.title ? nil : id, detail: model.alias == nil ? "" : model.name)
    }

    private func shown(_ id: String) -> Binding<Bool> {
        Binding(get: { models.first { $0.id == id }?.shown ?? false },
                set: { on in if let index = models.firstIndex(where: { $0.id == id }) { models[index].shown = on } })
    }

    /// The name typed for it; the agent's own, or nothing, is no name of the user's.
    private func alias(_ id: String) -> Binding<String> {
        Binding(get: { models.first { $0.id == id }?.alias ?? "" }, set: { typed in
            guard let index = models.firstIndex(where: { $0.id == id }) else { return }
            models[index].alias = typed.isEmpty || typed == models[index].name ? nil : typed
        })
    }

    /// The ones the search shows, all of them without one.
    private func check(_ on: Bool) {
        let ids = Set(listed.map(\.id))
        for index in models.indices where ids.contains(models[index].id) { models[index].shown = on }
    }

    private func move(_ id: String, to target: Int) {
        let visible = listed
        guard visible.indices.contains(target) else { return }
        withAnimation(.easeOut(duration: 0.15)) { models.move(id, to: visible[target].id) }
    }

    private func makeDefault(_ model: ChoiceModel) {
        preferred = model.id
        shown(model.id).wrappedValue = true
    }

    private func load() async {
        var answers: [String: ChoiceList] = [:]
        var failed: [String] = []
        await targets.ask { [id = agent.id] host -> Result<ChoiceList, Error> in
            do { return .success(try await host.request("agents.models", ["agent": .string(id)])) }
            catch { return .failure(error) }
        } answered: { host, answer in
            switch answer {
            case let .success(list): answers[host.id] = list
            case let .failure(error): failed.append(String(localized: "\(host.name)：\(error.localizedDescription)"))
            }
        }
        // The first machine's order and names, then what only the others have.
        var found: [ChoiceModel] = []
        var seen: Set<String> = []
        for host in targets {
            guard let list = answers[host.id] else { continue }
            if found.isEmpty {
                preferred = list.chosenDefault
                effective = list.default
            }
            found += list.models.filter { seen.insert($0.id).inserted }
        }
        models = found
        original = found
        originalPreferred = preferred
        if !failed.isEmpty { error = failed.joined(separator: "\n") }
        loaded = !found.isEmpty || failed.isEmpty
    }

    /// The same choice on every machine; one that fails says so. All checked is no restriction,
    /// so what the agent adds later is offered too.
    private func save() async {
        saving = true
        defer { saving = false }
        error = nil
        let kept = preferred.flatMap { id in models.contains { $0.id == id && $0.shown } ? id : nil }
        let params: [String: JSONValue] = [
            "agent": .string(agent.id),
            "order": .array(models.map { .string($0.id) }),
            "shown": checked == models.count ? .null : .array(models.filter(\.shown).map { .string($0.id) }),
            "names": .object(Dictionary(uniqueKeysWithValues: models.compactMap { model in model.alias.map { (model.id, .string($0)) } })),
            "default": kept.map { .string($0) } ?? .null
        ]
        var failed: [String] = []
        for host in targets {
            do {
                let _: JSONValue = try await host.request("agents.setModels", params)
            } catch {
                failed.append(String(localized: "\(host.name)：\(error.localizedDescription)"))
            }
        }
        if failed.isEmpty { dismiss() } else { error = failed.joined(separator: "\n") }
    }
}

/// The name a model goes by in OrZen; empty is the agent's own.
private struct ChoiceNameEditor: View {
    var name: String
    @Binding var alias: String

    var body: some View {
        HStack(spacing: 14) {
            Text("名称").font(.orzenUI).foregroundStyle(Color(Theme.t2))
            TextField("", text: $alias).textFieldStyle(.plain).inputBox(name, empty: alias.isEmpty)
        }
        .padding(16)
        .frame(width: 320)
    }
}
