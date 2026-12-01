import AppKit

/// The media viewer's and the video's colors, the same whatever the app's appearance: white words
/// and marks over pictures and the dark under them, and glass made darker than glass alone, so white
/// on it reads over a bright frame.
enum MediaInk {
    static let words = NSColor(white: 1, alpha: 0.88)
    /// What else is said, quieter: how many there are.
    static let quiet = NSColor(white: 1, alpha: 0.55)
    /// A kind's mark where a picture has not come yet.
    static let mark = NSColor(white: 1, alpha: 0.6)
    static let time = NSColor(white: 1, alpha: 0.85)
    static let played = NSColor(white: 1, alpha: 0.92)
    static let track = NSColor(white: 1, alpha: 0.28)
    /// Around the strip's current picture.
    static let ring = NSColor(white: 1, alpha: 0.9)
    /// Under a picture not shown yet in the strip.
    static let tile = NSColor(white: 1, alpha: 0.08)
    /// Over the window behind the viewer.
    static let backdrop = NSColor(white: 0, alpha: 0.72)
    /// Under a round mark of glass over a picture.
    static let underGlass = NSColor(white: 0, alpha: 0.4)
    /// Under a video's length on its picture.
    static let pill = NSColor(white: 0, alpha: 0.55)

    /// Glass holding `content`, the content's own fill `shade` of black under what is on it.
    static func darkGlass(_ glass: NSGlassEffectView, holding content: NSView, shade: CGFloat, radius: CGFloat = 20) {
        glass.cornerRadius = radius
        glass.contentView = content
        content.wantsLayer = true
        content.layer?.backgroundColor = NSColor(white: 0, alpha: shade).cgColor
        content.layer?.cornerRadius = radius
        content.layer?.cornerCurve = .continuous
    }
}
