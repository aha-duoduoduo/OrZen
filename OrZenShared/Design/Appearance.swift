#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Dark, light, or as the system is: chosen in settings and kept in the app's defaults. Dark
/// until chosen otherwise, as the app has always been.
enum AppearanceMode: String, CaseIterable, Identifiable {
    case system, light, dark
    var id: String { rawValue }

    private static let key = "orzen.appearance"

    static var saved: AppearanceMode {
        UserDefaults.standard.string(forKey: key).flatMap(Self.init(rawValue:)) ?? .dark
    }

    /// Kept, and taken on by every window at once: the colors are dynamic, and what is drawn
    /// with them draws again when the appearance changes.
    @MainActor func apply() {
        UserDefaults.standard.set(rawValue, forKey: Self.key)
        #if os(macOS)
        NSApp.appearance = appearance
        #else
        for scene in UIApplication.shared.connectedScenes {
            for window in (scene as? UIWindowScene)?.windows ?? [] { window.overrideUserInterfaceStyle = style }
        }
        #endif
    }

    var title: String {
        switch self {
        case .system: String(localized: "跟随系统")
        case .light: String(localized: "浅色")
        case .dark: String(localized: "深色")
        }
    }

    #if os(macOS)
    var appearance: NSAppearance? {
        switch self {
        case .system: nil
        case .light: NSAppearance(named: .aqua)
        case .dark: NSAppearance(named: .darkAqua)
        }
    }
    #else
    var style: UIUserInterfaceStyle {
        switch self {
        case .system: .unspecified
        case .light: .light
        case .dark: .dark
        }
    }
    #endif
}
