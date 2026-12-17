import AppKit

enum MediaInk {
    static let words = NSColor(white: 1, alpha: 0.88)
    static let quiet = NSColor(white: 1, alpha: 0.55)
    static let mark = NSColor(white: 1, alpha: 0.6)
    static let time = NSColor(white: 1, alpha: 0.85)
    static let played = NSColor(white: 1, alpha: 0.92)
    static let track = NSColor(white: 1, alpha: 0.28)
    static let ring = NSColor(white: 1, alpha: 0.9)
    static let tile = NSColor(white: 1, alpha: 0.08)
    static let backdrop = NSColor(white: 0, alpha: 0.72)
    static let underGlass = NSColor(white: 0, alpha: 0.4)
    static let pill = NSColor(white: 0, alpha: 0.55)

    static func darkGlass(_ glass: NSGlassEffectView, holding content: NSView, shade: CGFloat, radius: CGFloat = 20) {
        glass.cornerRadius = radius
        glass.contentView = content
        content.wantsLayer = true
        content.layer?.backgroundColor = NSColor(white: 0, alpha: shade).cgColor
        content.layer?.cornerRadius = radius
        content.layer?.cornerCurve = .continuous
    }
}
