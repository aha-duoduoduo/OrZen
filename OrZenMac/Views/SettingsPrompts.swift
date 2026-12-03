import OrZenKit
import SwiftUI

/// The agents' prompts in layers (docs/prompts.md), chosen by agent and model: on the left the
/// layers that can change (the global rules file, with each machine's and a comparison with
/// another agent's; what OrZen and the user add for the agent; the templates by model), on the
/// right everything the model gets, in order, what is said twice marked. The same on every
/// machine; the machine chosen above is the one whose agents and files are shown.
struct PromptsSection: View {
    var model: SettingsModel
    @State private var prompts: PromptsModel?
    @State private var sheet: PromptSheet?
    @State private var machinesOpen = false

    var body: some View {
        if let host = model.host {
            // A stack that is there before the page is, so its loading starts.
            VStack(alignment: .leading, spacing: 8) {
                if let prompts, prompts.host.id == host.id { page(prompts) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .task(id: host.id) {
                let loaded = PromptsModel(host: host, app: model.app)
                prompts = loaded
                await loaded.load()
            }
            .sheet(item: $sheet) { which in
                if let prompts { PromptSheetView(prompts: prompts, sheet: which) }
            }
        }
    }

    @ViewBuilder private func page(_ prompts: PromptsModel) -> some View {
        choices(prompts)
        if let error = prompts.error {
            SettingsNote(text: error, color: Theme.fail)
        }
        HStack(alignment: .top, spacing: 16) {
            VStack(alignment: .leading, spacing: 8) {
                rules(prompts)
                additions(prompts)
                templates(prompts)
                SettingsNote(text: String(localized: "改动同步到每台主机。新对话马上生效，进行中的对话空闲 30 分钟后生效。"))
            }
            .frame(width: 320)
            PromptFinalView(prompts: prompts)
        }
    }

    /// The agent, and the model whose prompt the right shows.
    private func choices(_ prompts: PromptsModel) -> some View {
        HStack(spacing: 10) {
            CapsuleChoice(options: prompts.agents.map { id in
                .init(id: id, title: prompts.agentName(id), dimmed: prompts.host.agent(id)?.isInstalled != true)
            }, chosen: prompts.agent) { id in
                prompts.agent = id
                prompts.model = nil
                Task { await prompts.compose() }
            }
            if !prompts.models.isEmpty {
                Picker("", selection: Binding(get: { prompts.modelId ?? "" }, set: { id in
                    prompts.model = id
                    Task { await prompts.compose() }
                })) {
                    ForEach(prompts.models, id: \.id) { Text(verbatim: $0.displayName).tag($0.id) }
                }
                .settingsMenu()
            }
            Spacer()
        }
        .padding(EdgeInsets(top: 6, leading: Theme.rowPad, bottom: 2, trailing: 0))
    }

    @ViewBuilder private func rules(_ prompts: PromptsModel) -> some View {
        let name = prompts.agentName(prompts.agent)
        let kept = prompts.layers?.rules[prompts.agent] != nil
        // The Host lists itself first; the app names this Mac otherwise than by its Host's id.
        let here = prompts.machines.first?.files?.first { $0.agent == prompts.agent }
        SettingsGroupLabel(text: String(localized: "全局规则文件")) {
            if prompts.agents.count > 1 {
                CardButton(title: String(localized: "对照…"), style: .soft, small: true) { sheet = .compare }
            }
        }
        SettingsCard {
            Button { sheet = .rules } label: {
                SettingsRow(title: String(localized: "\(name) 的规则"), detail: [
                    here?.lines.map { String(localized: "\($0) 条") } ?? String(localized: "还没有"),
                    kept ? String(localized: "由 OrZen 同步到每台主机") : String(localized: "各台各自的文件")
                ].joined(separator: " · "), first: true) { SettingsChevron() }
                .contentShape(Rectangle()).settingsHover()
            }
            .buttonStyle(.plain)
            Button { withAnimation(.easeOut(duration: 0.18)) { machinesOpen.toggle() } } label: {
                SettingsRow(title: String(localized: "各台主机"), detail: machinesSummary(prompts)) { SettingsChevron(open: machinesOpen) }
                    .contentShape(Rectangle()).settingsHover()
            }
            .buttonStyle(.plain)
            if machinesOpen {
                SettingsOpened {
                    ForEach(prompts.machines) { machine in
                        let file = machine.files?.first { $0.agent == prompts.agent }
                        SettingsRow(title: machine.name, detail: machineState(machine, file), first: true) { EmptyView() }
                    }
                }
                .transition(.opacity)
            }
        }
    }

    private func machinesSummary(_ prompts: PromptsModel) -> String {
        let running = prompts.machines.filter { $0.files?.contains { $0.agent == prompts.agent && $0.available } == true }
        let differing = running.filter { $0.files?.first { $0.agent == prompts.agent }?.kept == false }
        if running.isEmpty { return String(localized: "还没有装在任何主机上") }
        if !differing.isEmpty { return String(localized: "已装在 \(running.count) 台主机上，其中 \(differing.count) 台的文件和保存的不同") }
        return String(localized: "已装在 \(running.count) 台主机上")
    }

    private func machineState(_ machine: PromptMachine, _ file: PromptFile?) -> String {
        guard machine.online, let file else { return String(localized: "离线") }
        guard file.available else { return String(localized: "没有装") }
        let lines = file.lines.map { String(localized: "\($0) 条") } ?? String(localized: "还没有文件")
        return file.kept ? lines : String(localized: "\(lines) · 和保存的不同，下次改动会覆盖")
    }

    @ViewBuilder private func additions(_ prompts: PromptsModel) -> some View {
        let orzen = prompts.composition?.blocks.filter { $0.layer == "orzen" }.map(\.name) ?? []
        let own = prompts.layers?.harness[prompts.agent]
        SettingsGroupLabel(String(localized: "追加给 \(prompts.agentName(prompts.agent))"))
        SettingsCard {
            SettingsRow(title: String(localized: "OrZen 内置"), detail: orzen.isEmpty ? String(localized: "按对话不同") : orzen.joined(separator: String(localized: "、")), first: true) {
                Image(systemName: "lock").font(.system(size: 11)).foregroundStyle(Color(Theme.t3))
            }
            Button { sheet = .harness } label: {
                SettingsRow(title: String(localized: "你的规则"), detail: own.map(firstLine) ?? String(localized: "还没有，排在 OrZen 内置之后")) { SettingsChevron() }
                    .contentShape(Rectangle()).settingsHover()
            }
            .buttonStyle(.plain)
        }
    }

    @ViewBuilder private func templates(_ prompts: PromptsModel) -> some View {
        let mine = prompts.layers?.templates.filter { $0.agent == prompts.agent } ?? []
        SettingsGroupLabel(text: String(localized: "按模型追加")) {
            CardButton(title: String(localized: "新模板…"), style: .soft, small: true) { sheet = .template(nil) }
        }
        SettingsCard {
            if mine.isEmpty {
                SettingsRow(title: String(localized: "还没有模板"), detail: String(localized: "给这个 Agent 的几个模型加一段"), first: true)
            }
            ForEach(Array(mine.enumerated()), id: \.element.id) { index, template in
                Button { sheet = .template(template) } label: {
                    SettingsRow(title: template.name, detail: summary(template, prompts), first: index == 0) { SettingsChevron() }
                        .contentShape(Rectangle()).settingsHover()
                }
                .buttonStyle(.plain)
            }
        }
    }

    /// The mode and the models in one line, the chosen model said first when it is one of them.
    private func summary(_ template: PromptLayers.Template, _ prompts: PromptsModel) -> String {
        let agent = prompts.host.agent(prompts.agent)
        let names = template.models.map { agent?.modelName($0) ?? $0 }
        let models = switch names.count {
        case 0: String(localized: "没有模型")
        case 1, 2: names.joined(separator: String(localized: "、"))
        default: String(localized: "\(names.count) 个模型")
        }
        let current = prompts.modelId.map(template.models.contains) == true ? String(localized: " · 用于当前模型") : ""
        return "\(PromptLayers.modeName(template.mode)) · \(models)\(current)"
    }
}

func firstLine(_ text: String) -> String {
    text.split(whereSeparator: \.isNewline).first.map(String.init) ?? text
}

/// What a sheet on the prompts page edits.
enum PromptSheet: Identifiable {
    case rules, harness, compare
    case template(PromptLayers.Template?)

    var id: String {
        switch self {
        case .rules: "rules"
        case .harness: "harness"
        case .compare: "compare"
        case .template(let template): "template \(template?.id ?? "")"
        }
    }
}

/// Everything the chosen model gets, in order: each part under its name (OrZen's locked), what
/// another part says too marked in the warm color with where.
struct PromptFinalView: View {
    var prompts: PromptsModel
    @State private var opened: Set<String> = []

    /// A part longer than this shows its first lines until opened.
    private static let shown = 8

    var body: some View {
        let composition = prompts.composition
        let modelName = prompts.modelId.flatMap { prompts.host.agent(prompts.agent)?.modelName($0) } ?? prompts.agentName(prompts.agent)
        VStack(alignment: .leading, spacing: 8) {
            SettingsGroupLabel(text: String(localized: "\(modelName) 收到的内容")) {
                if let count = composition?.repeats.count, count > 0 {
                    Text("\(count) 处重复").font(.orzenMeta).foregroundStyle(Color(Theme.warm))
                }
                if let composition {
                    CardButton(title: String(localized: "拷贝"), style: .soft, small: true) {
                        let text = composition.blocks.compactMap(\.text).joined(separator: "\n\n")
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(text, forType: .string)
                    }
                }
            }
            SettingsCard {
                if let composition {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(composition.blocks) { block in part(block, repeats: composition.repeats, all: composition.blocks) }
                    }
                    .padding(.bottom, 12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    SettingsPlaceholder(text: String(localized: "读不到这台主机上的内容"), loading: !prompts.composed)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func part(_ block: PromptComposition.Block, repeats: [PromptComposition.Repeat], all: [PromptComposition.Block]) -> some View {
        HStack(spacing: 5) {
            if block.locked { Image(systemName: "lock").font(.system(size: 9)) }
            Text(verbatim: block.name)
        }
        .font(.system(size: Theme.capSize, weight: .semibold)).foregroundStyle(Color(Theme.t3))
        .padding(EdgeInsets(top: 12, leading: Theme.rowPad, bottom: 4, trailing: Theme.rowPad))
        if let text = block.text, !text.isEmpty {
            let lines = text.split(whereSeparator: \.isNewline).map(String.init)
            let open = opened.contains(block.id) || lines.count <= Self.shown + 2
            VStack(alignment: .leading, spacing: 3) {
                ForEach(Array((open ? lines : Array(lines.prefix(Self.shown))).enumerated()), id: \.offset) { _, line in
                    let twice = repeats.first { ($0.a.part == block.id && $0.a.line == line) || ($0.b.part == block.id && $0.b.line == line) }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(verbatim: line).font(.orzenMeta).foregroundStyle(Color(twice == nil ? Theme.t2 : Theme.t1))
                            .fixedSize(horizontal: false, vertical: true)
                        if let twice {
                            let other = twice.a.part == block.id ? twice.b.part : twice.a.part
                            Text("和“\(all.first { $0.id == other }?.name ?? other)”重复").font(.system(size: Theme.capSize)).foregroundStyle(Color(Theme.warm))
                        }
                    }
                    // The fill reaches past the words, which stay on the other lines' edge.
                    .background {
                        if twice != nil {
                            RoundedRectangle(cornerRadius: 6, style: .continuous).fill(Color(Theme.warm).opacity(0.10))
                                .padding(EdgeInsets(top: -2, leading: -6, bottom: -2, trailing: -6))
                        }
                    }
                }
                if !open {
                    Button(String(localized: "另 \(lines.count - Self.shown) 行")) { opened.insert(block.id) }
                        .buttonStyle(.plain).font(.orzenMeta).foregroundStyle(Color(Theme.t3))
                }
            }
            .padding(.horizontal, Theme.rowPad)
        } else {
            Text(block.layer == "builtin" ? String(localized: "随版本变，OrZen 读不到全文") : String(localized: "还没有"))
                .font(.orzenMeta).foregroundStyle(Color(Theme.t3)).padding(.horizontal, Theme.rowPad)
        }
    }
}
