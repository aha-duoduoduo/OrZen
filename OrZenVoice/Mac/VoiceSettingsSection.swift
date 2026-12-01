import AppKit
import SwiftUI

/// Voice input on this Mac, the settings' 语音输入: the machine that recognizes and its plugin
/// (only when it has more than one), and whether the words go out once spoken.
struct VoiceSettingsRows: View {
    @State private var choice: VoiceSettingsModel
    @AppStorage(VoicePreferences.sendsKey) private var sends = false

    init(app: AppModel) { _choice = State(initialValue: VoiceSettingsModel(app: app)) }

    var body: some View {
        #if !ORZEN_DEVICE_VOICE
        SettingsRow(title: String(localized: "识别用的主机"), first: true) {
            Picker("", selection: Binding(get: { choice.machine }, set: { choice.choose(machine: $0) })) {
                ForEach(choice.hosts) { host in Text(verbatim: host.name).tag(host.id) }
            }
            .settingsMenu()
        }
        .task(id: choice.machine) { await choice.load() }
        plugins
        #endif
        SettingsRow(title: String(localized: "说完直接发送"), detail: String(localized: "松开后不用再按发送"), first: Self.deviceVoice) {
            Toggle("", isOn: $sends).toggleStyle(.switch).labelsHidden()
        }
    }

    #if ORZEN_DEVICE_VOICE
    private static let deviceVoice = true
    #else
    private static let deviceVoice = false
    #endif

    @ViewBuilder private var plugins: some View {
        if let plugins = choice.plugins {
            if plugins.isEmpty {
                // A state, not a thing to click: what is missing and where it goes.
                SettingsRow(title: String(localized: "识别插件"), detail: String(localized: "这台主机还没有。把识别程序放进它的插件文件夹，放进去就能用")) {
                    // Its folder can be opened only here.
                    if choice.machine == LocalHost.key, let folder = choice.folder {
                        CardButton(title: String(localized: "打开插件文件夹"), style: .soft, small: true) {
                            NSWorkspace.shared.open(URL(fileURLWithPath: folder, isDirectory: true))
                        }
                    }
                }
            } else if plugins.count > 1 {
                SettingsRow(title: String(localized: "识别插件")) {
                    Picker("", selection: Binding(get: { choice.chosenPlugin ?? "" }, set: { choice.choose(plugin: $0) })) {
                        ForEach(plugins, id: \.self) { Text(verbatim: $0).tag($0) }
                    }
                    .settingsMenu()
                }
            }
        }
    }
}
