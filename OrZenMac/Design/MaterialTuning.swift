import AppKit
import Observation

/// The window's materials, tuned by hand in settings (Settings › 材质) while the user tries them
/// over their own wallpaper (2026-11-11): for each appearance and each surface, the system's glass
/// or a frost, the near black (dark) or near white (light) laid over it, the glass's style, and the
/// frost's kind, blending, whether it stays on in an inactive window, and its corners. Kept in this
/// Mac's defaults.
@MainActor @Observable
final class MaterialTuning {
    static let shared = MaterialTuning()

    enum Look: String, CaseIterable { case dark, light }

    enum Surface: String, CaseIterable {
        /// The main window's ground, which the reading area is; the settings window's.
        case ground, sidebar, composer, cards, settings

        /// Its own corners, which the glass keeps and a frost starts from.
        @MainActor var radius: CGFloat {
            switch self {
            case .ground, .settings: 0
            case .sidebar: Theme.sidebarCorner
            case .cards: Theme.windowCorner
            case .composer: ComposerView.radius
            }
        }
    }

    struct Style: Codable, Equatable {
        /// The system's glass, or a frost (`NSVisualEffectView`).
        var glass: Bool
        /// How much of the near black or near white lies over it, 0 to 1.
        var shade: Double
        /// The glass's clear style, which frosts less.
        var clear: Bool
        /// The frost's kind (`NSVisualEffectView.Material`), what it frosts (behind the window or
        /// what lies under it in the window), on in an inactive window too or as the window is,
        /// and its corners.
        var material: Int
        var behindWindow: Bool
        var alwaysActive: Bool
        var radius: Double
    }

    private var styles: [String: Style] = [:]

    private init() {
        let store = UserDefaults.standard
        for look in Look.allCases {
            for surface in Surface.allCases {
                let key = Self.key(surface, look)
                styles[key] = store.data(forKey: "orzen.material." + key).flatMap { try? JSONDecoder().decode(Style.self, from: $0) }
                    ?? Self.defaultStyle(surface, look)
            }
        }
    }

    func style(_ surface: Surface, _ look: Look) -> Style { styles[Self.key(surface, look)] ?? Self.defaultStyle(surface, look) }

    func set(_ surface: Surface, _ look: Look, _ style: Style) {
        let key = Self.key(surface, look)
        guard styles[key] != style else { return }
        styles[key] = style
        if let data = try? JSONEncoder().encode(style) { UserDefaults.standard.set(data, forKey: "orzen.material." + key) }
    }

    func reset(_ look: Look) {
        for surface in Surface.allCases { set(surface, look, Self.defaultStyle(surface, look)) }
    }

    /// The style for the appearance a view has.
    func style(_ surface: Surface, in appearance: NSAppearance) -> Style { style(surface, Self.look(of: appearance)) }

    static func look(of appearance: NSAppearance) -> Look {
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? .dark : .light
    }

    /// The near black or near white at the style's strength.
    static func shade(_ style: Style, _ look: Look) -> NSColor {
        let base = look == .dark ? 0x0A0A0B : 0xF7F7F8
        return NSColor(srgbRed: CGFloat(base >> 16 & 0xFF) / 255, green: CGFloat(base >> 8 & 0xFF) / 255, blue: CGFloat(base & 0xFF) / 255,
                       alpha: style.shade)
    }

    /// What the user settled on over their own wallpaper (2026-11-12, as it stood in the
    /// installed app): every surface glass, the reading area under three quarters of the near
    /// black or near white, the floating ones under half, the settings window and the overlays
    /// under 70% in the dark, half in the light. A frost, once chosen, starts from the window
    /// ground's former one: the window's frost behind it.
    static func defaultStyle(_ surface: Surface, _ look: Look) -> Style {
        let shade: Double = switch (look, surface) {
        case (_, .ground): 0.75
        case (.dark, .settings): 0.7
        case (_, _): 0.5
        }
        return Style(glass: true, shade: shade, clear: false, material: NSVisualEffectView.Material.underWindowBackground.rawValue,
                     behindWindow: true, alwaysActive: true, radius: surface.radius)
    }

    private static func key(_ surface: Surface, _ look: Look) -> String { look.rawValue + "." + surface.rawValue }
}
