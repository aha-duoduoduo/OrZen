#if os(macOS)
import AppKit
#else
import UIKit
#endif

// The code in OrZenShared is built into the Mac app and the iPhone and iPad app. What AppKit and
// UIKit name differently has one name here; everything else is the same on both.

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
    /// One color for the dark appearance and one for the light, taken as the view drawing it is.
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
    /// The same font slanted.
    var italic: PlatformFont {
        #if os(macOS)
        NSFontManager.shared.convert(self, toHaveTrait: .italicFontMask)
        #else
        fontDescriptor.withSymbolicTraits(fontDescriptor.symbolicTraits.union(.traitItalic)).map { UIFont(descriptor: $0, size: pointSize) } ?? self
        #endif
    }
}

extension PlatformImage {
    /// A picture drawn by `draw` into a box of `size` points whose origin is its top left, as the
    /// app's views are.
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
    /// What this device tells a Host it is, which the Host notes on what is sent from it.
    @MainActor static var clientName: String {
        #if os(macOS)
        "Mac"
        #else
        UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        #endif
    }

    /// This device's own name, which a machine lists it by once paired.
    @MainActor static var name: String {
        #if os(macOS)
        Host.current().localizedName ?? "Mac"
        #else
        UIDevice.current.name
        #endif
    }

    /// What a machine notes a device paired with it runs.
    static var platform: String {
        #if os(macOS)
        "macOS"
        #else
        UIDevice.current.userInterfaceIdiom == .pad ? "ipados" : "ios"
        #endif
    }

    /// The app is in front, so what is on screen is being looked at.
    @MainActor static var isActive: Bool {
        #if os(macOS)
        NSApp?.isActive ?? true
        #else
        UIApplication.shared.applicationState != .background
        #endif
    }

    /// Posted, with the center that posts each, when the app comes back to be used: the Mac
    /// waking or the app coming to the front; the phone's app coming back to the screen.
    @MainActor static var returningNotifications: [(NotificationCenter, Notification.Name)] {
        #if os(macOS)
        [(NSWorkspace.shared.notificationCenter, NSWorkspace.didWakeNotification), (.default, NSApplication.didBecomeActiveNotification)]
        #else
        [(.default, UIApplication.willEnterForegroundNotification)]
        #endif
    }

    /// Posted when the app is about to stop running, or, on the phone, leaves the screen, after
    /// which the system may end it without another word.
    static var leavingNotification: Notification.Name {
        #if os(macOS)
        NSApplication.willTerminateNotification
        #else
        UIApplication.didEnterBackgroundNotification
        #endif
    }
}

enum Drawing {
    /// The context a view's drawing, or a picture being drawn, goes into now.
    static var context: CGContext? {
        #if os(macOS)
        NSGraphicsContext.current?.cgContext
        #else
        UIGraphicsGetCurrentContext()
        #endif
    }

    /// Fills a rounded box in the context drawn into now.
    static func fill(_ rect: CGRect, radius: CGFloat, color: PlatformColor) {
        guard let context else { return }
        context.saveGState()
        context.setFillColor(color.cgColor)
        context.addPath(CGPath(roundedRect: rect, cornerWidth: min(radius, rect.width / 2), cornerHeight: min(radius, rect.height / 2), transform: nil))
        context.fillPath()
        context.restoreGState()
    }
}
