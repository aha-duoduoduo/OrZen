import AppKit
import OrZenKit
import SwiftUI

/// The settings window's content on its own material, as tuned in Settings › 材质 (`MaterialTuning`):
/// at first the frost and shade the main window's ground had.
final class SettingsController: NSViewController {
    private let hosting: NSHostingView<SettingsView>

    init(rootView: SettingsView) {
        hosting = NSHostingView(rootView: rootView)
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError() }

    override func loadView() {
        let ground = MaterialView(.settings)
        ground.frame = NSRect(x: 0, y: 0, width: 1000, height: 700)
        hosting.safeAreaRegions = []
        ground.contentView = hosting
        view = ground
    }
}

/// Settings: the pages on a panel at the left, in four groups, each row as the main window's
/// sidebar draws its own; the page's title in the top row beside the window's buttons, with the
/// machine it shows at the row's end for what is set per machine; its groups under it.
struct SettingsView: View {
    @State var model: SettingsModel
    private let fontScale = FontScale.shared

    var body: some View {
        let _ = fontScale.shown
        HStack(spacing: 0) {
            navigation
            VStack(alignment: .leading, spacing: 0) {
                topBar
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if let error = model.error {
                            SettingsNote(text: error, color: Theme.fail)
                        }
                        content
                    }
                    .padding(EdgeInsets(top: 4, leading: Theme.columnMargin, bottom: Theme.columnMargin, trailing: Theme.columnMargin))
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .scrollIndicators(.automatic)
                // What runs past the bottom fades out over its last 24 points, as the lists do.
                .mask(VStack(spacing: 0) {
                    Color.black
                    LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: 24)
                })
            }
            .id(model.section)
            // The page going leaves at once and the new one fades in: crossed, two layouts show
            // through each other.
            .transition(.asymmetric(insertion: .opacity, removal: .identity))
        }
        .animation(.easeOut(duration: 0.15), value: model.section)
        // Switches on, in the one filled control's gray rather than the system's accent.
        .tint(Color(Theme.switchOn))
        .frame(minWidth: 860, maxWidth: .infinity, minHeight: 560, maxHeight: .infinity)
        .task { await model.load() }
    }

    /// The page's title on the rows' words' edge; a page opened from another, that one's name to
    /// go back by; what is set per machine, the machines at the end.
    private var topBar: some View {
        HStack(spacing: 8) {
            if let parent = model.section.parent {
                Button { model.section = parent } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left").font(.system(size: 11, weight: .semibold))
                        Text(parent.title).font(.orzenUI)
                    }
                    .foregroundStyle(Color(Theme.t3))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            Text(model.section.title).font(.system(size: Theme.uiSize, weight: .semibold)).foregroundStyle(Color(Theme.t1))
            Spacer(minLength: 12)
            if model.section.perMachine, model.app.hosts.count > 1 {
                CapsuleChoice(options: model.app.hosts.map { .machine($0) }, chosen: model.machineId, compact: true) { model.machineId = $0 }
            }
        }
        .frame(height: Theme.topBar)
        .padding(.leading, Theme.columnMargin + Theme.rowPad)
        .padding(.trailing, Theme.columnMargin)
    }

    private var navigation: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(SettingsModel.Section.groups, id: \.title) { group in
                Text(group.title).font(.system(size: Theme.capSize, weight: .semibold)).foregroundStyle(Color(Theme.t3))
                    .frame(height: Theme.label, alignment: .bottomLeading)
                    .padding(.leading, 8).padding(.bottom, 2)
                ForEach(group.sections) { section in
                    SettingsNavRow(section: section, selected: section == model.section || section == model.section.parent) {
                        model.section = section
                    }
                }
            }
            Spacer()
        }
        // The first group's name sits under the window's buttons, as the sidebar's rows do.
        .padding(EdgeInsets(top: max(24, Theme.topBar - Theme.label), leading: 8, bottom: 8, trailing: 8))
        .frame(width: Self.navigationWidth)
        .background(Color(Theme.raise), in: RoundedRectangle(cornerRadius: Theme.windowCorner, style: .continuous))
        .padding(EdgeInsets(top: 8, leading: 8, bottom: 8, trailing: 0))
    }

    /// Narrower than the main window's sidebar, as the pages want the width.
    static var navigationWidth: CGFloat { max(220, (220 * (1 + (Theme.fontScale - 1) * 0.45)).rounded()) }

    @ViewBuilder private var content: some View {
        switch model.section {
        case .usage: UsageSection(model: model)
        case .machine: MachinesSection(model: model)
        case .agents: AgentsSection(model: model)
        case .prompts: PromptsSection(model: model)
        case .harness: HarnessSection(model: model)
        case .extensions: ExtensionsSection(model: model)
        case .general: GeneralSection(model: model)
        case .materials: MaterialSection()
        }
    }
}

/// A page in the list, drawn as the main window's sidebar draws a row: the chosen one filled and
/// lifted by a shadow, the one under the pointer lightly filled.
private struct SettingsNavRow: View {
    var section: SettingsModel.Section
    var selected: Bool
    var choose: () -> Void
    @State private var hovered = false

    var body: some View {
        Button(action: choose) {
            HStack(spacing: Theme.scaled(6)) {
                Image(systemName: section.symbol).font(.system(size: Theme.symbolRow)).symbolVariant(.none)
                    .foregroundStyle(Color(selected ? Theme.t1 : Theme.t3))
                    .frame(width: Theme.scaled(18))
                Text(section.title).font(.orzenUI).foregroundStyle(Color(selected ? Theme.t1 : Theme.rowTitle))
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 8)
            .frame(height: Theme.row)
            .background {
                RoundedRectangle(cornerRadius: Theme.fillRadius(Theme.row), style: .continuous)
                    .fill(selected ? Color(Theme.pick) : hovered ? Color(Theme.hover) : .clear)
                    .shadow(color: .black.opacity(selected ? 0.3 : 0), radius: 1, y: 1)
                    .padding(.vertical, 1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovered = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

// MARK: Sections

/// This Mac's own choices: the notifications here and on the phone, voice input, where folders
/// and files open, how this Mac reaches the others, and last the appearance and its materials.
private struct GeneralSection: View {
    var model: SettingsModel
    private let fontScale = FontScale.shared
    @State private var apps = OpenWith.installed
    @State private var opener = OpenWith.preferred?.id ?? ""
    @State private var relayOnly = Tunnel.relayOnly
    @State private var language = AppLanguage.saved
    @AppStorage(Notifier.waitingKey) private var waiting = true
    @AppStorage(Notifier.doneKey) private var done = true

    var body: some View {
        SectionLabelText(text: String(localized: "通知"))
        SettingsCard {
            // What decides whether any of this works comes first, as a state with the one thing
            // to do; the choices below stay as they are, preferences for when it is allowed.
            let blocked = model.app.notificationsBlocked
            if blocked {
                SettingsRow(title: String(localized: "系统没有允许 OrZen 发通知"), first: true) {
                    CardButton(title: String(localized: "打开系统设置"), style: .soft, small: true) { model.openNotificationSettings() }
                }
            }
            SettingsRow(title: String(localized: "等你处理时"), detail: String(localized: "Agent 请求权限、提问或等你确认计划"), first: !blocked) {
                Toggle("", isOn: $waiting).toggleStyle(.switch).labelsHidden()
            }
            SettingsRow(title: String(localized: "一轮结束时"), detail: String(localized: "做完或出错；你停止的不提醒")) {
                Toggle("", isOn: $done).toggleStyle(.switch).labelsHidden()
            }
        }
        SectionLabelText(text: String(localized: "语音输入"))
        SettingsCard { VoiceSettingsRows(app: model.app) }
        SettingsNote(text: String(localized: "按住输入框说话，松开结束，按 Esc 取消"))
        SectionLabelText(text: String(localized: "打开方式"))
        SettingsCard {
            SettingsRow(title: String(localized: "打开文件夹和文件"), first: true) {
                Picker("", selection: Binding(get: { opener }, set: { id in
                    guard let app = apps.first(where: { $0.id == id }) else { return }
                    OpenWith.choose(app)
                    opener = id
                })) {
                    ForEach(apps, id: \.id) { app in
                        Label { Text(app.name) } icon: { Image(nsImage: Self.small(app.icon)).renderingMode(.original) }.tag(app.id)
                    }
                }
                .settingsMenu()
            }
        }
        SectionLabelText(text: String(localized: "连接"))
        SettingsCard {
            SettingsRow(title: String(localized: "只走中继"), detail: String(localized: "这台 Mac 从外面连其他主机时不尝试直连"), first: true) {
                Toggle("", isOn: $relayOnly).toggleStyle(.switch).labelsHidden()
                    .onChange(of: relayOnly) { _, on in Tunnel.relayOnly = on }
            }
        }
        SectionLabelText(text: String(localized: "settings.display", defaultValue: "显示"))
        SettingsCard {
            SettingsRow(title: String(localized: "外观"), first: true) {
                CapsuleChoice(options: AppearanceMode.allCases.map { .init(id: $0, title: $0.title) }, chosen: model.appearance) {
                    model.appearance = $0
                }
            }
            SettingsRow(title: String(localized: "字号"), detail: String(localized: "⌘+ 放大，⌘- 缩小，⌘0 恢复默认")) {
                HStack(spacing: 8) {
                    if !fontScale.isDefault {
                        CardButton(title: String(localized: "恢复默认"), style: .soft, small: true) { fontScale.reset() }
                            .fixedSize()
                    }
                    Slider(value: Binding(get: { fontScale.scale }, set: { fontScale.scale = $0 }),
                           in: FontScale.range, step: FontScale.sliderStep)
                        .frame(width: 150)
                    Text(verbatim: fontScale.percentText)
                        .font(.orzenMeta).monospacedDigit().foregroundStyle(Color(Theme.t2))
                        .fixedSize()
                        .frame(minWidth: 48, alignment: .trailing)
                }
            }
            SettingsRow(title: String(localized: "语言")) {
                HStack(spacing: 8) {
                    // Shown in it once the app opens again.
                    if language.resolved != AppLanguage.running {
                        CardButton(title: String(localized: "重新打开"), style: .soft, small: true) { AppLanguage.relaunch() }
                            .fixedSize()
                    }
                    // A menu, as the languages may grow many.
                    Picker("", selection: Binding(get: { language }, set: { choice in
                        language = choice
                        choice.save()
                    })) {
                        ForEach(AppLanguage.allCases) { Text(verbatim: $0.title).tag($0) }
                    }
                    .settingsMenu()
                }
            }
            Button { model.section = .materials } label: {
                SettingsRow(title: String(localized: "材质"), detail: String(localized: "正文区、侧栏、输入框与卡片的玻璃和深浅")) {
                    SettingsChevron()
                }
                .contentShape(Rectangle())
                .settingsHover()
            }
            .buttonStyle(.plain)
        }
    }

    private static func small(_ icon: NSImage) -> NSImage {
        icon.size = NSSize(width: 16, height: 16)
        return icon
    }
}

