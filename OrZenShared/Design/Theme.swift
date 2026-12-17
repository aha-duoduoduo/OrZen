import OrZenKit
import QuartzCore
import SwiftUI

/// The design spec in one place (canvas `tokens()`): the colors are the same everywhere; the sizes
/// are the Mac's, or one size up for touch on the iPhone and iPad. Views use these names, never raw
/// numbers or colors.
enum Theme {

    #if os(macOS)
    static let ground = dynamic(hex(0x0A0A0B), hex(0xF7F7F8))
    #else
    static let ground = dynamic(hex(0x000000), hex(0xFFFFFF))
    #endif
    static let groundTint = dynamic(hex(0x0A0A0B, alpha: 0.55), hex(0xF7F7F8, alpha: 0.5))
    static let overlayFill = dynamic(hex(0x343436), hex(0xF4F4F5))
    static let overlayEdge = dynamic(white(0.10), black(0.08))
    static let floatFill = dynamic(hex(0x343436), hex(0xFFFFFF))
    #if os(macOS)
    static let t1 = dynamic(white(0.82), black(0.80))
    static let t2 = dynamic(white(0.60), black(0.66))
    #else
    /// On the phone's black 82% read slightly dim; 85% is as far as it goes before the glare.
    static let t1 = dynamic(white(0.85), black(0.80))
    static let t2 = dynamic(white(0.75), black(0.66))
    #endif
    /// Quiet text that is still read (times, details, descriptions): 4.5:1 on the window's ground,
    /// the panels and the cards on them (at 0.47 it measured 4.2:1 on a card; in the light
    /// appearance 0.50 measured 3.9:1 on the ground).
    #if os(macOS)
    static let t3 = dynamic(white(0.52), black(0.58))
    #else
    static let t3 = dynamic(white(0.55), black(0.58))
    #endif
    #if os(macOS)
    static let quoteBar = dynamic(white(0.52 * 0.55), black(0.58 * 0.55))
    #else
    static let quoteBar = dynamic(white(0.55 * 0.55), black(0.58 * 0.55))
    #endif
    static let sel = dynamic(white(0.08), black(0.06))
    static let raise = dynamic(white(0.05), black(0.035))
    /// The Mac settings' cards: as raised as the rest in the dark; in the light, whiter than the
    /// frosted window under them, which a gray that dark barely told apart (2026-11-30).
    static let settingsCard = dynamic(white(0.05), white(0.55))
    static let bubble = dynamic(white(0.055), black(0.04))
    static let sheet = dynamic(hex(0x2B2B2D), hex(0xF4F4F5))
    static let code = dynamic(white(0.045), black(0.035))
    static let inlineCode = dynamic(white(0.08), black(0.055))
    static let linkLine = dynamic(white(0.34), black(0.30))
    static let line = dynamic(white(0.08), black(0.08))
    static let rowLine = dynamic(white(0.05), black(0.06))
    #if os(macOS)
    static let pick = dynamic(white(0.10), hex(0xFFFFFF))
    static let hover = dynamic(white(0.05), black(0.03))
    static let rowTitle = dynamic(white(0.72), black(0.73))
    #else
    static let pick = dynamic(white(0.065), hex(0xFFFFFF))
    /// Under the pointer in a list: well below the chosen row's fill, so the two never read alike.
    static let hover = dynamic(white(0.04), black(0.03))
    #endif
    static let pickedEdge = dynamic(white(0.16), black(0.14))
    static let track = dynamic(white(0.26), black(0.16))
    static let knob = dynamic(white(0.14), black(0.07))
    /// A file or folder waiting to be sent, drawn in two grays rather than the system's colors.
    static let fileBack = dynamic(white(0.34), black(0.16))
    static let fileFace = dynamic(white(0.5), black(0.26))
    static let textSelection = dynamic(white(0.24), black(0.14))
    /// Marks that hint and are not read, such as a group's dots: well under any text, and still
    /// 3:1 on the ground, as marks that tell something need (WCAG 1.4.11).
    static let faint = dynamic(white(0.38), black(0.44))
    static let dotDone = dynamic(white(0.30), black(0.30))
    static let dotQuiet = dynamic(white(0.14), black(0.14))
    #if os(macOS)
    static let solid = dynamic(hex(0xF2F2F2), hex(0x1D1D1F))
    #else
    static let solid = dynamic(hex(0x9E9E9E), hex(0x5E5E60))
    #endif
    static let glassTone = dynamic(hex(0x292929), hex(0xFAFAFA))
    static let deckCard = dynamic(hex(0x0D0D0E), hex(0xFFFFFF))
    static let deckDim = dynamic(black(0.62), black(0.22))
    static let groupCard = dynamic(white(0.07), black(0.04))
    /// A switch turned on, in the settings of both: the one filled control's mid gray, never the
    /// system's accent, as color is kept for what waits for the user.
    static let switchOn = dynamic(hex(0x9E9E9E), hex(0x5E5E60))
    /// A small surface over the text, such as a preview beside a mark: opaque, so the lines under
    /// it never show through.
    static let float = dynamic(hex(0x252527), hex(0xFFFFFF))
    static let solidInk = dynamic(hex(0x0A0A0B), hex(0xFFFFFF))
    static let warm = dynamic(hex(0xE9B872), hex(0x9A6200))
    static let fail = dynamic(hex(0xF2827A), hex(0xC0392B))
    static let find = dynamic(hex(0xE9B872, alpha: 0.45), hex(0xE9B872, alpha: 0.35))
    static let findCurrent = dynamic(hex(0xE9B872), hex(0xE9B872))
    static let findCurrentText = dynamic(hex(0x1A1408), hex(0x1A1408))
    static let added = dynamic(hex(0x5FB878, alpha: 0.14), hex(0x2E8B57, alpha: 0.12))
    static let removed = dynamic(hex(0xE0685F, alpha: 0.14), hex(0xC0392B, alpha: 0.10))
    static let codeKeyword = dynamic(hex(0xC4A7E7), hex(0x7E6A9E))
    static let codeString = dynamic(hex(0x9CCFD8), hex(0x3E7C87))
    static let codeNumber = dynamic(hex(0xEBBCBA), hex(0xB4635E))
    #if os(macOS)
    static let codeComment = dynamic(white(0.38), black(0.50))
    #else
    static let codeComment = dynamic(white(0.41), black(0.50))
    #endif
    static let addedText = dynamic(hex(0x7CC48E, alpha: 0.85), hex(0x2E8B57))
    static let removedText = dynamic(hex(0xE58A82, alpha: 0.85), hex(0xC0392B))
    /// A failed step, its icon and its count: the removed lines' red, the steps' lines keeping one red.
    static let stepFail = removedText

    nonisolated static var fontScale: CGFloat { FontScale.current }
    nonisolated static func scaled(_ value: CGFloat) -> CGFloat { (value * fontScale * 2).rounded() / 2 }
    private nonisolated static func scaledLine(_ value: CGFloat) -> CGFloat { (value * fontScale).rounded() }

    #if os(macOS)
    nonisolated static var capSize: CGFloat { scaled(11) }
    nonisolated static var metaSize: CGFloat { scaled(12) }
    nonisolated static var uiSize: CGFloat { scaled(13) }
    nonisolated static var readSize: CGFloat { scaled(14) }
    nonisolated static var readLine: CGFloat { scaledLine(24) }
    nonisolated static var metaLine: CGFloat { scaledLine(18) }
    nonisolated static var codeLine: CGFloat { scaledLine(18) }
    nonisolated static var tableLine: CGFloat { scaledLine(20) }
    nonisolated static var mediaSize: CGFloat { scaled(11) }
    #else
    /// The iPad: its points are larger than the phone's and it is held as far, so its words are a
    /// size smaller, between the phone's and the Mac's (the user, 2026-12-03). Set at launch.
    nonisolated(unsafe) static var pad = false
    static var capSize: CGFloat { pad ? 12 : 13 }
    static var metaSize: CGFloat { pad ? 12 : 13 }
    static var uiSize: CGFloat { pad ? 14 : 15 }
    static var readSize: CGFloat { pad ? 15 : 17 }
    static var readLine: CGFloat { pad ? 24 : 26 }
    static var metaLine: CGFloat { pad ? 17 : 18 }
    static let codeLine: CGFloat = 18
    static var tableLine: CGFloat { pad ? 20 : 22 }
    static let mediaSize: CGFloat = 12
    static var titleSize: CGFloat { pad ? 15 : 17 }
    #endif

    static let dimmed: CGFloat = 0.55

    static func ui(_ weight: PlatformFont.Weight = .regular) -> PlatformFont { .systemFont(ofSize: uiSize, weight: weight) }
    static func meta(_ weight: PlatformFont.Weight = .regular) -> PlatformFont { .systemFont(ofSize: metaSize, weight: weight) }
    static func read(_ weight: PlatformFont.Weight = .regular) -> PlatformFont { .systemFont(ofSize: readSize, weight: weight) }
    static var mono: PlatformFont { .monospacedSystemFont(ofSize: metaSize, weight: .regular) }

    #if os(macOS)
    static let sidebarWidth: CGFloat = 248
    static let topBar: CGFloat = 52
    nonisolated static var column: CGFloat { (720 * (1 + (fontScale - 1) * 0.65)).rounded() }
    static let columnMargin: CGFloat = 32
    nonisolated static var row: CGFloat { max(26, scaledLine(30)) }
    nonisolated static var label: CGFloat { max(24, scaledLine(28)) }
    static let fold: CGFloat = 20
    static let control: CGFloat = 28
    static let iconSize: CGFloat = 14
    nonisolated static var stepIcon: CGFloat { max(14, scaledLine(14)) }
    nonisolated static var symbolBeside: CGFloat { scaled(11) }
    nonisolated static var symbolRow: CGFloat { scaled(13) }
    nonisolated static var composerControl: CGFloat { scaledLine(control) }
    nonisolated static var actionsHeight: CGFloat { max(24, scaledLine(24)) }
    static let settingsRow: CGFloat = 40
    static let rowPad: CGFloat = 16
    static let sidebarInset: CGFloat = 8
    static let sidebarCorner: CGFloat = 8
    static let cardRadius: CGFloat = 16
    static let bubblePadding = PlatformInsets(top: 10, left: 14, bottom: 10, right: 14)
    static let codeRadius: CGFloat = 12
    static func fillRadius(_ height: CGFloat) -> CGFloat { height >= control ? 8 : 6 }
    #else
    /// The reading column: the screen's width less its margins, at most 720 on a wide screen.
    static let column: CGFloat = 720
    static let columnMargin: CGFloat = 16
    static let row: CGFloat = 44
    static let label: CGFloat = 40
    static let fold: CGFloat = 28
    static let control: CGFloat = 36
    static let iconSize: CGFloat = 16
    static let stepIcon: CGFloat = 14
    static let actionsHeight: CGFloat = 32
    static let cardRadius: CGFloat = 20
    static let bubblePadding = PlatformInsets(top: 10, left: 16, bottom: 10, right: 16)
    static let codeRadius: CGFloat = 14
    static let floatButton: CGFloat = 44
    #endif
    static let bubbleMaxShare: CGFloat = 0.85
    static let codeFoldLines = 40

    static func gap(_ gap: RowGap) -> CGFloat {
        switch gap {
        case .none: 0
        case .exchange: readLine * 1.5
        case .turn: readLine * 0.75
        case .item: readLine * 0.5
        case .section: readLine
        case .afterHeader: readLine * 0.25
        case .stepsEdge: 8
        case .step: 4
        }
    }

    static let quickDuration: TimeInterval = 0.2
    static var transitionTiming: CAMediaTimingFunction { CAMediaTimingFunction(name: .easeInEaseOut) }

    private static func dynamic(_ dark: PlatformColor, _ light: PlatformColor) -> PlatformColor { .dynamic(dark, light) }
    private static func white(_ alpha: CGFloat) -> PlatformColor { PlatformColor(white: 1, alpha: alpha) }
    private static func black(_ alpha: CGFloat) -> PlatformColor { PlatformColor(white: 0, alpha: alpha) }
    private static func hex(_ value: UInt32, alpha: CGFloat = 1) -> PlatformColor { .srgb(value, alpha: alpha) }
}

extension Color {
    #if os(macOS)
    init(_ color: NSColor) { self.init(nsColor: color) }
    #else
    init(_ color: UIColor) { self.init(uiColor: color) }
    #endif
}

extension AnyTransition {
    /// One thing giving its place to another: the old fades first, the new after it, so no text
    /// lies over text (a question to the next, one tab's list to the other's).
    static var handOff: AnyTransition {
        .asymmetric(insertion: .opacity.animation(.easeOut(duration: 0.12).delay(0.07)), removal: .opacity.animation(.easeIn(duration: 0.07)))
    }
}

extension Font {
    static var orzenCap: Font { Font.system(size: Theme.capSize) }
    static var orzenMeta: Font { Font.system(size: Theme.metaSize) }
    static var orzenUI: Font { Font.system(size: Theme.uiSize) }
    static var orzenMono: Font { Font.system(size: Theme.metaSize, design: .monospaced) }
    #if os(macOS)
    static var orzenSheetTitle: Font { Font.system(size: (15 * Theme.fontScale * 2).rounded() / 2, weight: .semibold) }
    #else
    static var orzenSheetTitle: Font { Font.system(size: 17, weight: .semibold) }
    #endif
}
