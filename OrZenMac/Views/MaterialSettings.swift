import AppKit
import SwiftUI

/// The window's materials, tried over one's own wallpaper (`MaterialTuning`): for the dark and
/// the light appearance apart, each surface's glass or frost and what goes with it. They change
/// in the window as they are moved.
struct MaterialSection: View {
    private let tuning = MaterialTuning.shared
    private let look = MaterialTuning.look(of: NSApp.effectiveAppearance)

    // The set tuned is the appearance the app has now, chosen under 通用 › 外观: no second
    // 外观 here that changes nothing on the screen (2026-11-17).
    var body: some View {
        surface(.ground, String(localized: "正文区"))
        surface(.sidebar, String(localized: "侧栏"))
        surface(.composer, String(localized: "输入框"))
        surface(.cards, String(localized: "子代理卡片"))
        surface(.settings, String(localized: "设置窗口"))
        SettingsCard {
            SettingsRow(title: look == .dark ? String(localized: "恢复深色的默认值") : String(localized: "恢复浅色的默认值"), first: true) {
                CardButton(title: String(localized: "恢复"), style: .soft, small: true) { tuning.reset(look) }
            }
        }
    }

    @ViewBuilder
    private func surface(_ surface: MaterialTuning.Surface, _ title: String) -> some View {
        let style = tuning.style(surface, look)
        let edit = { (change: (inout MaterialTuning.Style) -> Void) in
            var next = tuning.style(surface, look)
            change(&next)
            tuning.set(surface, look, next)
        }
        SectionLabelText(text: title)
        SettingsCard {
            SettingsRow(title: String(localized: "材质"), first: true) {
                CapsuleChoice(options: [.init(id: true, title: String(localized: "玻璃")), .init(id: false, title: String(localized: "磨砂"))],
                              chosen: style.glass) { value in edit { $0.glass = value } }
            }
            SettingsRow(title: look == .dark ? String(localized: "近黑色强度") : String(localized: "近白色强度")) {
                slider(Binding(get: { style.shade }, set: { value in edit { $0.shade = value } }), in: 0...1) {
                    "\(Int(($0 * 100).rounded()))%"
                }
            }
            if style.glass {
                SettingsRow(title: String(localized: "玻璃样式")) {
                    CapsuleChoice(options: [.init(id: false, title: String(localized: "标准")), .init(id: true, title: String(localized: "清透"))],
                                  chosen: style.clear) { value in edit { $0.clear = value } }
                }
            } else {
                SettingsRow(title: String(localized: "磨砂种类")) {
                    Picker("", selection: Binding(get: { style.material }, set: { value in edit { $0.material = value } })) {
                        ForEach(Self.materials, id: \.0.rawValue) { material, name in Text(name).tag(material.rawValue) }
                    }
                    .settingsMenu()
                }
                SettingsRow(title: String(localized: "混合方式"), detail: String(localized: "透出桌面，或透出窗口里它下面的内容")) {
                    CapsuleChoice(options: [.init(id: true, title: String(localized: "窗口后面")), .init(id: false, title: String(localized: "窗口里面"))],
                                  chosen: style.behindWindow) { value in edit { $0.behindWindow = value } }
                }
                SettingsRow(title: String(localized: "一直生效"), detail: String(localized: "关掉后，窗口不在前台时磨砂变成纯色")) {
                    Toggle("", isOn: Binding(get: { style.alwaysActive }, set: { value in edit { $0.alwaysActive = value } }))
                        .toggleStyle(.switch).labelsHidden()
                }
                if surface != .sidebar {
                    SettingsRow(title: String(localized: "圆角")) {
                        slider(Binding(get: { style.radius }, set: { value in edit { $0.radius = value.rounded() } }), in: 0...32) {
                            String(localized: "\(Int($0.rounded())) 点")
                        }
                    }
                }
            }
        }
    }

    private func slider(_ value: Binding<Double>, in range: ClosedRange<Double>, label: @escaping (Double) -> String) -> some View {
        HStack(spacing: 10) {
            Slider(value: value, in: range).frame(width: 180)
            Text(verbatim: label(value.wrappedValue))
                .font(.orzenMeta).monospacedDigit().foregroundStyle(Color(Theme.t2))
                .fixedSize()
                .frame(minWidth: (40 * Theme.fontScale).rounded(), alignment: .trailing)
        }
    }

    /// The system's frosts, by what it made each for.
    private static let materials: [(NSVisualEffectView.Material, String)] = [
        (.underWindowBackground, String(localized: "窗口底层")),
        (.windowBackground, String(localized: "窗口背景")),
        (.underPageBackground, String(localized: "页面底层")),
        (.contentBackground, String(localized: "内容背景")),
        (.sidebar, String(localized: "侧栏")),
        (.headerView, String(localized: "表头")),
        (.titlebar, String(localized: "标题栏")),
        (.menu, String(localized: "菜单")),
        (.popover, String(localized: "弹出框")),
        (.sheet, String(localized: "弹出窗口")),
        (.hudWindow, String(localized: "浮动面板")),
        (.fullScreenUI, String(localized: "全屏界面")),
        (.toolTip, String(localized: "提示框")),
        (.selection, String(localized: "选中")),
    ]
}
