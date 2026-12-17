#if os(macOS)
import AppKit
#else
import UIKit
#endif

#if os(macOS)
typealias PlatformFont = NSFont
typealias PlatformColor = NSColor
typealias PlatformImage = NSImage
typealias PlatformInsets = NSEdgeInsets
#else
typealias PlatformFont = UIFont
typealias PlatformColor = UIColor
typealias PlatformImage = UIImage
typealias PlatformInsets = UIEdgeInsets
#endif

extension PlatformColor {
    static func dynamic(_ dark: PlatformColor, _ light: PlatformColor) -> PlatformColor {
        #if os(macOS)
        NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
        }
        #else
        UIColor { traits in traits.userInterfaceStyle == .dark ? dark : light }
        #endif
    }

    static func srgb(_ value: UInt32, alpha: CGFloat = 1) -> PlatformColor {
        let red = CGFloat((value >> 16) & 0xFF) / 255, green = CGFloat((value >> 8) & 0xFF) / 255, blue = CGFloat(value & 0xFF) / 255
        #if os(macOS)
        return NSColor(srgbRed: red, green: green, blue: blue, alpha: alpha)
        #else
        return UIColor(red: red, green: green, blue: blue, alpha: alpha)
        #endif
    }
}

extension PlatformFont {
    var italic: PlatformFont {
        #if os(macOS)
        NSFontManager.shared.convert(self, toHaveTrait: .italicFontMask)
        #else
        fontDescriptor.withSymbolicTraits(fontDescriptor.symbolicTraits.union(.traitItalic)).map { UIFont(descriptor: $0, size: pointSize) } ?? self
        #endif
    }
}

extension PlatformImage {
    static func drawn(_ size: CGSize, _ draw: @escaping (CGRect) -> Void) -> PlatformImage {
        #if os(macOS)
        NSImage(size: size, flipped: true) { rect in
            draw(rect)
            return true
        }
        #else
        UIGraphicsImageRenderer(size: size).image { context in draw(context.format.bounds) }
        #endif
    }
}

enum Device {
    @MainActor static var clientName: String {
        #if os(macOS)
        "Mac"
        #else
        UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        #endif
    }

    @MainActor static var name: String {
        #if os(macOS)
        Host.current().localizedName ?? "Mac"
        #else
        UIDevice.current.name
        #endif
    }

    static var platform: String {
        #if os(macOS)
        "macOS"
        #else
        UIDevice.current.userInterfaceIdiom == .pad ? "ipados" : "ios"
        #endif
    }

    @MainActor static var isActive: Bool {
        #if os(macOS)
        NSApp?.isActive ?? true
        #else
        UIApplication.shared.applicationState != .background
        #endif
    }

    @MainActor static var returningNotifications: [(NotificationCenter, Notification.Name)] {
        #if os(macOS)
        [(NSWorkspace.shared.notificationCenter, NSWorkspace.didWakeNotification), (.default, NSApplication.didBecomeActiveNotification)]
        #else
        [(.default, UIApplication.willEnterForegroundNotification)]
        #endif
    }

    static var leavingNotification: Notification.Name {
        #if os(macOS)
        NSApplication.willTerminateNotification
        #else
        UIApplication.didEnterBackgroundNotification
        #endif
    }
}

enum Drawing {
    static var context: CGContext? {
        #if os(macOS)
        NSGraphicsContext.current?.cgContext
        #else
        UIGraphicsGetCurrentContext()
        #endif
    }

    static func fill(_ rect: CGRect, radius: CGFloat, color: PlatformColor) {
        guard let context else { return }
        context.saveGState()
        context.setFillColor(color.cgColor)
        context.addPath(CGPath(roundedRect: rect, cornerWidth: min(radius, rect.width / 2), cornerHeight: min(radius, rect.height / 2), transform: nil))
        context.fillPath()
        context.restoreGState()
    }
}
