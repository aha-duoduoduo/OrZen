import OrZenKit
import SwiftUI

/// The Host's optional features, grouped by what they are for, each with what it does and a
/// switch; one with settings opens, as rows do in the settings, to show them, drawn by their
/// type. The ones other pages stand on (versions, sign-in, Pi's and the Harnesses' settings,
/// limits, usage, the shared settings) have no switch here; the tunnel's settings are each
/// machine's, on the machines page. A change is saved when it is made.
struct ExtensionsSection: View {
    var model: SettingsModel
    @State private var open: Set<String> = []
    @State private var importing = false

    /// What the other pages and the apps stand on: not listed, so not turned off by mistake.
    static let foundations: Set<String> = ["agent-updates", "login", "machine", "pi-config", "prompts", "harness-config", "limits", "usage", "preferences", "tunnel"]

    /// The groups, in order; an extension in none of them, installed later, goes under 其他.
    static let groups: [(title: String, names: [String])] = [
        (String(localized: "对话"), ["aside", "titles", "translate", "delegate", "handoff", "automation", "idle-compaction", "memory", "media", "moves", "commands", "voice"]),
        (String(localized: "文件"), ["checkpoints", "files", "chats"]),
        (String(localized: "协作与自动化"), ["relay", "keep-awake", "webhooks", "ucu"]),
        (String(localized: "资料"), ["library", "import"])
    ]

    /// What the built-in extensions are called here; one installed later goes by its own name.
    static let titles = [
        "aside": String(localized: "旁问"), "automation": String(localized: "自动继续与定时"), "chats": String(localized: "聊天文件夹"), "checkpoints": String(localized: "文件快照"),
        "commands": String(localized: "斜杠命令记录"), "delegate": String(localized: "子代理"), "files": String(localized: "文件"), "handoff": String(localized: "换 Agent 时交接"),
        "import": String(localized: "导入旧会话"), "keep-awake": String(localized: "保持唤醒"), "library": String(localized: "搜索与分类"), "media": String(localized: "显示图片与文件"),
        "memory": String(localized: "共用项目记忆"), "moves": String(localized: "移动对话"), "relay": String(localized: "对话协作"), "titles": String(localized: "自动标题"),
        "translate": String(localized: "翻译"), "ucu": String(localized: "UCU 请求"), "webhooks": String(localized: "推送"),
        "idle-compaction": String(localized: "空闲时压缩"), "voice": String(localized: "语音输入")
    ]

    /// What the built-in extensions do, in the app's language; one installed later says it itself.
    static let descriptions = [
        "aside": String(localized: "在对话旁边问一句，可以带上对话的内容，Agent 只读"),
        "automation": String(localized: "额度恢复后、Host 重启后自动继续；定时与循环发送消息"),
        "chats": String(localized: "告诉 Agent 怎样使用没有项目的聊天文件夹，聊天移到项目后整理原来的文件夹"),
        "checkpoints": String(localized: "每一轮开始与结束时给工作目录拍快照，可以查看改动、还原文件"),
        "commands": String(localized: "记下用过的斜杠命令，手机的命令列表把最近用过的排在前面"),
        "delegate": String(localized: "把任务交给这台主机上任意的 Agent 与模型"),
        "files": String(localized: "浏览文件夹，查找、查看与下载工作目录里的文件"),
        "handoff": String(localized: "换 Agent 或会话无法续接时，把新 Agent 没看过的内容补给它"),
        "idle-compaction": String(localized: "对话空闲到 Agent 的缓存快要失效时，先压缩上下文"),
        "voice": String(localized: "用识别插件把 App 发来的声音转成文字"),
        "import": String(localized: "把各 Agent 原来的会话导入为对话，接着在原会话上继续"),
        "keep-awake": String(localized: "对话在运行或定时任务快到时，阻止 Mac 空闲睡眠"),
        "library": String(localized: "搜索以前对话的标题和消息（Agent 也能用），并给对话分类"),
        "media": String(localized: "告诉 Agent 怎样显示图片、视频、音频与文件，并保留一份副本"),
        "memory": String(localized: "同一项目里的 Codex、Pi 对话也读写 Claude Code 的项目记忆"),
        "moves": String(localized: "对话移到别的项目，或移到另一台主机上的项目"),
        "relay": String(localized: "对话之间互发消息、分工合作：角色、任务板、发布状态；对方可以在另一台主机上"),
        "titles": String(localized: "用模型给新对话起标题"),
        "translate": String(localized: "用你指定的模型，把英文的回答和思考翻译成中文"),
        "ucu": String(localized: "把 UCU 里等你处理的事显示到对话里，并把回答送回去"),
        "webhooks": String(localized: "把一轮结束、等待回答等事件签名后发到推送服务，通知你的手机")
    ]

    var body: some View {
        let listed = model.extensions.filter { !Self.foundations.contains($0.name) }
        let known = Set(Self.groups.flatMap(\.names))
        let others = listed.filter { !known.contains($0.name) }
        ForEach(Self.groups, id: \.title) { group in
            let items = group.names.compactMap { name in listed.first { $0.name == name } }
            if !items.isEmpty { card(group.title, items) }
        }
        if !others.isEmpty { card(String(localized: "其他"), others) }
        Color.clear.frame(height: 0).sheet(isPresented: $importing) {
            if let host = model.host { ImportSheet(host: host) }
        }
    }

    private func card(_ title: String, _ items: [ExtensionInfo]) -> some View {
        Group {
            SectionLabelText(text: title)
            SettingsCard {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    row(item, first: index == 0)
                }
            }
        }
    }

    private func row(_ item: ExtensionInfo, first: Bool) -> some View {
        let opens = !item.settings.isEmpty && item.enabled
        let opened = opens && open.contains(item.name)
        return VStack(spacing: 0) {
            HStack(spacing: 12) {
                // The row opens where it has settings: anywhere on its words, as a disclosure.
                let words = HStack(spacing: 12) {
                    SettingsWords(title: Self.titles[item.name] ?? item.name, detail: item.error ?? Self.descriptions[item.name] ?? item.description,
                                  detailColor: item.error == nil ? Theme.t3 : Theme.fail)
                    Spacer(minLength: 12)
                    // Well clear of the switch, so the two are not taken for one control.
                    if opens { SettingsChevron(open: opened).padding(.trailing, 14) }
                }
                .contentShape(Rectangle())
                if opens {
                    Button {
                        withAnimation(.easeOut(duration: 0.18)) {
                            if opened { open.remove(item.name) } else { open.insert(item.name) }
                        }
                    } label: { words }
                    .buttonStyle(.plain)
                } else {
                    words
                }
                // Bringing old sessions in is something to do, not a setting.
                if item.name == "import", item.enabled {
                    CardButton(title: String(localized: "导入…"), style: .soft, small: true) { importing = true }
                }
                Toggle("", isOn: Binding(get: { item.enabled }, set: { model.setEnabled(item.name, $0) }))
                    .toggleStyle(.switch).labelsHidden()
            }
            .padding(.horizontal, Theme.rowPad)
            .padding(.vertical, 10)
            .frame(minHeight: Theme.settingsRow)
            .overlay(alignment: .top) { if !first { SettingsLine() } }
            if opened {
                SettingsOpened {
                    ForEach(Array(item.settings.enumerated()), id: \.element.id) { index, setting in
                        if setting.type == "models", let host = model.host {
                            HarnessModelRows(setting: setting, host: host) { model.configure(item.name, setting.key, $0) }
                        } else {
                            SettingsRow(title: setting.label, detail: setting.type == "boolean" || setting.type == "choice" ? setting.description : nil, first: index == 0) {
                                SettingField(setting: setting) { model.configure(item.name, setting.key, $0) }
                            }
                        }
                    }
                }
                .transition(.opacity)
            }
        }
    }
}

/// One setting, by its type: a switch, a number, a choice, text, a list one per line, or a secret
/// that can be replaced but not read.
struct SettingField: View {
    var setting: SettingSpec
    var save: (JSONValue) -> Void
    @State private var text = ""
    /// What the box was filled with, so leaving it unchanged saves nothing.
    @State private var original = ""
    @State private var wrong = false
    @FocusState private var focused: Bool

    var body: some View {
        switch setting.type {
        case "boolean":
            Toggle("", isOn: Binding(get: { (setting.value ?? setting.default)?.bool ?? false }, set: { save(.bool($0)) }))
                .toggleStyle(.switch).labelsHidden()
        case "choice":
            Picker("", selection: Binding(get: { (setting.value ?? setting.default)?.string ?? "" }, set: { save(.string($0)) })) {
                ForEach(setting.choices ?? [], id: \.value) { Text($0.label).tag($0.value) }
            }
            .settingsMenu()
        case "secret":
            SecureField("", text: $text).textFieldStyle(.plain)
                .inputBox(String(localized: "输入新的值"), empty: text.isEmpty).font(.orzenUI)
                .frame(maxWidth: 280)
                .onSubmit { if !text.isEmpty { save(.string(text)); text = "" } }
        default:
            let lines = setting.type == "list" || setting.type == "json"
            VStack(alignment: .trailing, spacing: 4) {
                TextField("", text: $text, axis: lines ? .vertical : .horizontal).textFieldStyle(.plain)
                    .inputBox(setting.description ?? "", empty: text.isEmpty, height: lines ? nil : 30)
                    .font(setting.type == "number" ? .system(size: Theme.uiSize).monospacedDigit() : .orzenUI)
                    .focused($focused)
                    .onAppear {
                        text = shown(setting.value ?? setting.default)
                        original = text
                    }
                    // Saved when it is left as well as on Return: clicking away, another page.
                    .onSubmit(commit)
                    .onChange(of: focused) { _, now in if !now { commit() } }
                    .onDisappear(perform: commit)
                    .onChange(of: text) { wrong = false }
                if wrong {
                    Text(setting.type == "number" ? String(localized: "要填数字") : String(localized: "格式不对，没有保存"))
                        .font(.orzenMeta).foregroundStyle(Color(Theme.fail))
                }
            }
            .frame(maxWidth: setting.type == "number" ? 96 : 360, alignment: .trailing)
        }
    }

    private func commit() {
        guard text != original else { return }
        guard let value = parsed() else { wrong = true; return }
        original = text
        save(value)
    }

    private func shown(_ value: JSONValue?) -> String {
        switch value {
        case .number(let number): number.rounded() == number ? String(Int(number)) : String(number)
        case .string(let string): string
        case .array(let items): items.compactMap(\.string).joined(separator: "\n")
        case .object, .bool: (try? JSONEncoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
        default: ""
        }
    }

    private func parsed() -> JSONValue? {
        switch setting.type {
        case "number": Double(text.trimmingCharacters(in: .whitespaces)).map(JSONValue.number)
        case "list": .array(text.split(whereSeparator: \.isNewline).map { .string(String($0).trimmingCharacters(in: .whitespaces)) })
        case "json": try? JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
        default: .string(text)
        }
    }
}

/// A `models` setting: a row for each Harness the machine offers, its conversations' model chosen
/// from all the machine's agents, or 自动.
private struct HarnessModelRows: View {
    var setting: SettingSpec
    var host: HostModel
    var save: (JSONValue) -> Void

    var body: some View {
        let chosen = (setting.value ?? setting.default)?.object ?? [:]
        let generators = host.agents.filter(\.available)
        ForEach(Array(generators.enumerated()), id: \.element.id) { index, harness in
            SettingsRow(title: String(localized: "\(harness.name) 的对话").spacedName, first: index == 0) {
                ModelPicker(value: chosen[harness.id], agents: generators) { picked in
                    var next = chosen
                    next[harness.id] = picked
                    save(.object(next))
                }
            }
        }
    }
}

/// 自动, or a model of one of the machine's agents, under its agent's name. One set to an agent the
/// machine no longer offers stays shown, by its IDs.
private struct ModelPicker: View {
    var value: JSONValue?
    var agents: [AgentInfo]
    /// `{agent, model}`, or nil for 自动.
    var choose: (JSONValue?) -> Void

    var body: some View {
        let chosen = value?["agent"]?.string.map { Self.tag($0, value?["model"]?.string) } ?? ""
        let known = agents.contains { agent in agent.models.isEmpty ? Self.tag(agent.id, nil) == chosen : agent.models.contains { Self.tag(agent.id, $0.id) == chosen } }
        // One chosen before it was left out of its agent's list still shows by its name.
        let name = value.flatMap { value in agents.first { $0.id == value["agent"]?.string }?.modelName(value["model"]?.string) }
        Picker("", selection: Binding(get: { chosen }, set: { tag in
            let parts = tag.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            choose(parts.count == 2 ? .object(["agent": .string(parts[0]), "model": parts[1].isEmpty ? .null : .string(parts[1])]) : nil)
        })) {
            Text("自动").tag("")
            if !known, !chosen.isEmpty {
                Text(name ?? chosen.replacingOccurrences(of: "\n", with: " · ")).tag(chosen)
            }
            ForEach(agents) { agent in
                if agent.models.isEmpty {
                    Text(agent.name).tag(Self.tag(agent.id, nil))
                } else {
                    Section(agent.name) {
                        ForEach(agent.models) { Text($0.displayName).tag(Self.tag(agent.id, $0.id)) }
                    }
                }
            }
        }
        .settingsMenu()
    }

    /// The agent and the model in one tag; a model's ID may hold a slash, as Pi's do.
    private static func tag(_ agent: String, _ model: String?) -> String { "\(agent)\n\(model ?? "")" }
}
