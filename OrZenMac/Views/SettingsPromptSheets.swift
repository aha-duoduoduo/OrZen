import OrZenKit
import SwiftUI

/// The prompts page's sheets: what each one edits.
struct PromptSheetView: View {
    var prompts: PromptsModel
    var sheet: PromptSheet

    var body: some View {
        switch sheet {
        case .rules: PromptRulesSheet(prompts: prompts)
        case .harness: PromptHarnessSheet(prompts: prompts)
        case .compare: PromptCompareSheet(prompts: prompts)
        case .template(let template): PromptTemplateSheet(prompts: prompts, template: template)
        }
    }
}

/// A sheet's title, its text box and its buttons, as the settings' forms are laid out.
private struct PromptTextForm<Extra: View>: View {
    var title: String
    var note: String
    @Binding var text: String
    var error: String?
    var saving: Bool
    /// What is saved over has been read: before, saving would write the empty box over it.
    var ready = true
    var save: () -> Void
    @ViewBuilder var extra: Extra
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(title).font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
            VStack(alignment: .leading, spacing: 6) {
                TextEditor(text: $text)
                    .scrollContentBackground(.hidden).padding(.horizontal, -5)
                    .inputBox(empty: text.isEmpty, height: nil)
                    .font(.system(size: Theme.uiSize))
                Text(note).font(.orzenMeta).foregroundStyle(Color(Theme.t3))
            }
            HStack(spacing: 8) {
                extra
                if let error { Text(error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).lineLimit(2) }
                Spacer()
                CardButton(title: String(localized: "取消"), style: .soft, shortcut: .cancelAction) { dismiss() }
                CardButton(title: saving ? String(localized: "正在保存…") : String(localized: "保存"), style: .solid, shortcut: .defaultAction, action: save)
                    .disabled(saving || !ready)
            }
        }
        .sheetSurface()
        .frame(width: 640, height: 560)
    }
}

/// The agent's global rules file: written to every machine that runs it once saved here.
private struct PromptRulesSheet: View {
    var prompts: PromptsModel
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var kept = false
    @State private var loaded = false
    @State private var saving = false
    @State private var releasing = false
    @State private var error: String?

    var body: some View {
        let agent = prompts.agent
        PromptTextForm(title: String(localized: "\(prompts.agentName(agent)) 的全局规则"),
                       note: kept ? String(localized: "保存后同步到装了它的每台主机，Agent 在会话开始时读取")
                                  : String(localized: "这是这台主机上的文件，保存后由 OrZen 同步到装了它的每台主机"),
                       text: $text, error: error, saving: saving, ready: loaded, save: {
            Task {
                saving = true
                error = await prompts.change("prompts.setRules", ["agent": .string(agent), "content": .string(text)])
                saving = false
                if error == nil { dismiss() }
            }
        }) {
            if kept {
                CardButton(title: String(localized: "不再同步到每台主机…"), style: .soft) { releasing = true }
                    .confirmationDialog(String(localized: "不再由 OrZen 写这个文件？"), isPresented: $releasing) {
                        Button(String(localized: "不再同步")) {
                            Task {
                                error = await prompts.change("prompts.releaseRules", ["agent": .string(agent)])
                                if error == nil { dismiss() }
                            }
                        }
                    } message: {
                        Text("各台主机保留现在的文件，之后各改各的。")
                    }
            }
        }
        .task {
            if let rules = await prompts.rules(agent) {
                text = rules.content
                kept = rules.kept
                loaded = true
            } else {
                error = String(localized: "读不到现在的规则，先不能保存")
            }
        }
    }
}

/// What the user adds to the agent's system prompt, after what OrZen adds.
private struct PromptHarnessSheet: View {
    var prompts: PromptsModel
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var saving = false
    @State private var error: String?

    var body: some View {
        let agent = prompts.agent
        PromptTextForm(title: String(localized: "追加给 \(prompts.agentName(agent))"),
                       note: String(localized: "会话开始时追加在系统提示末尾，排在 OrZen 内置之后；清空就不追加"),
                       text: $text, error: error, saving: saving, save: {
            Task {
                saving = true
                error = await prompts.change("prompts.setHarness", ["agent": .string(agent), "content": .string(text)])
                saving = false
                if error == nil { dismiss() }
            }
        }) { EmptyView() }
        .onAppear { text = prompts.layers?.harness[agent] ?? "" }
    }
}

/// A template: its name, how it goes in (Pi's can take the global rules' place), the text, and the
/// agent's models that use it. A model another template has moves to this one.
private struct PromptTemplateSheet: View {
    var prompts: PromptsModel
    var template: PromptLayers.Template?
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var mode = "append"
    @State private var content = ""
    @State private var models: Set<String> = []
    @State private var saving = false
    @State private var removing = false
    @State private var error: String?

    private var agent: String { template?.agent ?? prompts.agent }

    /// The agent's models on the machine, then any this template names that it no longer lists.
    private var choices: [(id: String, name: String)] {
        let listed = prompts.host.agent(agent)?.models.map { (id: $0.id, name: $0.displayName) } ?? []
        let known = Set(listed.map(\.id))
        return listed + (template?.models ?? []).filter { !known.contains($0) }.map { (id: $0, name: prompts.host.agent(agent)?.modelName($0) ?? $0) }
    }

    private func elsewhere(_ id: String) -> String? {
        prompts.layers?.templates.first { $0.agent == agent && $0.name != template?.name && $0.models.contains(id) }?.name
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(template == nil ? String(localized: "新模板 · \(prompts.agentName(agent))") : String(localized: "模板 · \(prompts.agentName(agent))"))
                    .font(.orzenSheetTitle).foregroundStyle(Color(Theme.t1))
                Spacer()
                if agent == "pi" {
                    CapsuleChoice(options: ["append", "replace"].map { .init(id: $0, title: PromptLayers.modeName($0)) }, chosen: mode) { mode = $0 }
                }
            }
            TextField("", text: $name).textFieldStyle(.plain).inputBox(String(localized: "名称"), empty: name.isEmpty)
            VStack(alignment: .leading, spacing: 6) {
                TextEditor(text: $content)
                    .scrollContentBackground(.hidden).padding(.horizontal, -5)
                    .inputBox(String(localized: "提示词"), empty: content.isEmpty, height: nil)
                    .font(.system(size: Theme.uiSize))
                Text(mode == "replace" ? String(localized: "代替全局规则文件，项目里的照常加载") : String(localized: "追加在系统提示末尾，排在“你的规则”之后"))
                    .font(.orzenMeta).foregroundStyle(Color(Theme.t3))
            }
            modelList
            footer
        }
        .sheetSurface()
        .frame(width: 600, height: 600)
        .onAppear {
            guard let template else { return }
            name = template.name
            mode = template.mode
            content = template.content
            models = Set(template.models)
        }
    }

    private var modelList: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("模型").font(.system(size: Theme.metaSize, weight: .semibold)).foregroundStyle(Color(Theme.t3))
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(choices, id: \.id) { choice in
                        let picked = models.contains(choice.id)
                        Button {
                            if picked { models.remove(choice.id) } else { models.insert(choice.id) }
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: picked ? "checkmark.square.fill" : "square")
                                    .font(.system(size: 13)).foregroundStyle(Color(picked ? Theme.t1 : Theme.t3)).frame(width: 16)
                                Text(verbatim: choice.name).font(.orzenUI).foregroundStyle(Color(Theme.t1)).lineLimit(1)
                                Spacer(minLength: 8)
                                if let other = elsewhere(choice.id) {
                                    Text(picked ? String(localized: "从“\(other)”移过来") : String(localized: "在用“\(other)”"))
                                        .font(.orzenMeta).foregroundStyle(Color(picked ? Theme.warm : Theme.t3)).lineLimit(1)
                                }
                            }
                            .padding(.horizontal, 12).frame(height: 30)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if choices.isEmpty {
                        Text("这台主机的 \(prompts.agentName(agent)) 没有模型").font(.orzenUI).foregroundStyle(Color(Theme.t3)).padding(12)
                    }
                }
                .padding(.vertical, 4)
            }
            .frame(height: 150)
            .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }

    private var footer: some View {
        HStack(spacing: 8) {
            if let template {
                CardButton(title: String(localized: "删除…"), style: .danger) { removing = true }
                    .confirmationDialog(String(localized: "删除“\(template.name)”？"), isPresented: $removing) {
                        Button(String(localized: "删除"), role: .destructive) {
                            Task {
                                error = await prompts.change("prompts.removeTemplate", ["agent": .string(agent), "name": .string(template.name)])
                                if error == nil { dismiss() }
                            }
                        }
                    } message: {
                        Text("用它的模型不再追加这一段。")
                    }
            }
            if let error {
                Text(error).font(.orzenMeta).foregroundStyle(Color(Theme.fail)).lineLimit(2)
            }
            Spacer()
            CardButton(title: String(localized: "取消"), style: .soft, shortcut: .cancelAction) { dismiss() }
            CardButton(title: saving ? String(localized: "正在保存…") : String(localized: "保存"), style: .solid, shortcut: .defaultAction) {
                Task {
                    saving = true
                    defer { saving = false }
                    var params: [String: JSONValue] = [
                        "agent": .string(agent), "name": .string(name), "mode": .string(agent == "pi" ? mode : "append"), "content": .string(content),
                        "models": .array(choices.map(\.id).filter(models.contains).map { .string($0) })
                    ]
                    if let template { params["previous"] = .string(template.name) }
                    error = await prompts.change("prompts.saveTemplate", params)
                    if error == nil { dismiss() }
                }
            }
            .disabled(saving || name.trimmingCharacters(in: .whitespaces).isEmpty || content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
    }
}
