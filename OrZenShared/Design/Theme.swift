import Observation
import OrZenKit
import os
import QuartzCore
import SwiftUI

/// User-chosen text scale on the Mac: saved in defaults, changed from Settings › 通用 › 显示 or
/// ⌘+ / ⌘- / ⌘0. Readable from any thread (`FontScale.current`), as transcripts are laid out in
/// the background. Reading it counts as observing it: a SwiftUI body that takes any scaled size of
/// `Theme` is drawn again when the scale changes, also one whose own inputs stay the same. AppKit
/// views that keep what they made of a size follow `didChangeNotification`.
nonisolated final class FontScale: Observable, Sendable {
    static let shared = FontScale()
    static let didChangeNotification = Notification.Name("OrZenFontScaleDidChange")
    static let range: ClosedRange<Double> = 0.8...1.6
    static let keyStep: Double = 0.1
    static let sliderStep: Double = 0.05
    private static let key = "orzen.fontScale"

    private let registrar = ObservationRegistrar()
    private let value = OSAllocatedUnfairLock<Double>(initialState: savedValue())

    /// The scale `Theme` sizes take; always 1 on the phone.
    static var current: CGFloat {
        #if os(macOS)
        CGFloat(shared.scale)
        #else
        1
        #endif
    }

    var scale: Double {
        registrar.access(self, keyPath: \.scale)
        return value.withLock { $0 }
    }

    private init() {}

    private static func savedValue() -> Double {
        let raw = UserDefaults.standard.double(forKey: key)
        guard raw > 0 else { return 1 }
        return clamp(raw)
    }

    private static func clamp(_ value: Double) -> Double {
        let clamped = min(max(value, range.lowerBound), range.upperBound)
        return (clamped / sliderStep).rounded() * sliderStep
    }

    @MainActor func set(_ wanted: Double) {
        let next = Self.clamp(wanted)
        guard abs(next - value.withLock { $0 }) > 0.0001 else { return }
        registrar.withMutation(of: self, keyPath: \.scale) { value.withLock { $0 = next } }
        UserDefaults.standard.set(next, forKey: Self.key)
        NotificationCenter.default.post(name: Self.didChangeNotification, object: self)
    }

    var canZoomIn: Bool { scale < Self.range.upperBound - 0.001 }
    var canZoomOut: Bool { scale > Self.range.lowerBound + 0.001 }
    var isDefault: Bool { abs(scale - 1) < 0.001 }
    var percentText: String { "\(Int((scale * 100).rounded()))%" }

    @MainActor func zoomIn() { set((floor(scale / Self.keyStep + 0.001) + 1) * Self.keyStep) }
    @MainActor func zoomOut() { set((ceil(scale / Self.keyStep - 0.001) - 1) * Self.keyStep) }
    @MainActor func reset() { set(1) }
}

/// The design spec in one place (canvas `tokens()`): the colors are the same everywhere; the sizes
/// are the Mac's, or one size up for touch on the iPhone and iPad. Views use these names, never raw
/// numbers or colors.
enum Theme {
    // MARK: Colors (dark, light)

    #if os(macOS)
    static let ground = dynamic(hex(0x0A0A0B), hex(0xF7F7F8))
    #else
    /// The phone has no desktop behind it to blur: its ground is the screen's own black or white.
    static let ground = dynamic(hex(0x000000), hex(0xFFFFFF))
    #endif
    /// Laid over the blurred desktop behind the window: dark enough to read on for hours, thin
    /// enough that the desktop still colors it.
    static let groundTint = dynamic(hex(0x0A0A0B, alpha: 0.55), hex(0xF7F7F8, alpha: 0.5))
    /// A panel over the whole window (⌘K, the folder picker), opaque.
    static let overlayFill = dynamic(hex(0x343436), hex(0xF4F4F5))
    /// Its fine edge, where it ends over the dimmed window.
    static let overlayEdge = dynamic(white(0.10), black(0.08))
    /// A round button floating over the text, such as back to the bottom.
    static let floatFill = dynamic(hex(0x343436), hex(0xFFFFFF))
    /// All text that is read: answers, titles, your messages, emphasis, one brightness for all of
    /// it, bold set apart by its weight alone. Nothing is brighter: brighter titles and bold words
    /// read as glaring spots, and brighter, larger text as a whole was worse still.
    #if os(macOS)
    static let t1 = dynamic(white(0.82), black(0.80))
    static let t2 = dynamic(white(0.60), black(0.66))
    #else
    /// On the phone's black 82% read slightly dim; 85% is as far as it goes before the glare.
    static let t1 = dynamic(white(0.85), black(0.80))
    /// On the phone's black, quieter text needs more light to read as well: white 60% is APCA
    /// Lc 47 there, under the Lc 60 for text to be read; 75% is Lc 68.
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
    /// The bar beside a quote, in an answer, in your message and over the composer: t3 at 55%, a
    /// quiet gray that marks the passage without coloring it.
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
    /// A sheet's own window, opaque and neutral: the system's is tinted by the desktop.
    static let sheet = dynamic(hex(0x2B2B2D), hex(0xF4F4F5))
    static let code = dynamic(white(0.045), black(0.035))
    /// Behind a word of code inside a sentence.
    static let inlineCode = dynamic(white(0.08), black(0.055))
    /// A link's underline, quieter than its text.
    static let linkLine = dynamic(white(0.34), black(0.30))
    static let line = dynamic(white(0.08), black(0.08))
    /// Between the rows of a list in a card, a request's choices and the phone's commands: fainter
    /// than `line` and from the words on, the rows reading as one list.
    static let rowLine = dynamic(white(0.05), black(0.06))
    #if os(macOS)
    /// The chosen row's fill, twice the pointer's, so the two are told apart on the sidebar.
    static let pick = dynamic(white(0.10), hex(0xFFFFFF))
    /// Under the pointer, in a list and on a button alike.
    static let hover = dynamic(white(0.05), black(0.03))
    /// A list row's title at rest: under the titles that ask for a look (the open conversation,
    /// one running, waiting or not seen yet), which keep the read text's brightness, and over
    /// the quiet ones' `t2`. 8:1 on the sidebar.
    static let rowTitle = dynamic(white(0.72), black(0.73))
    #else
    static let pick = dynamic(white(0.065), hex(0xFFFFFF))
    /// Under the pointer in a list: well below the chosen row's fill, so the two never read alike.
    static let hover = dynamic(white(0.04), black(0.03))
    #endif
    /// The edge of a row picked along with the open one: outlined, where the open one is filled.
    static let pickedEdge = dynamic(white(0.16), black(0.14))
    static let track = dynamic(white(0.26), black(0.16))
    /// What is on in the phone's Harness panel: the gear under the finger, the shield while the
    /// permissions show.
    static let knob = dynamic(white(0.14), black(0.07))
    /// A file or folder waiting to be sent, drawn in two grays rather than the system's colors.
    static let fileBack = dynamic(white(0.34), black(0.16))
    static let fileFace = dynamic(white(0.5), black(0.26))
    /// Behind words chosen while typing in place, as a title being renamed: neutral, as the
    /// accent is kept for what needs the user.
    static let textSelection = dynamic(white(0.24), black(0.14))
    /// Marks that hint and are not read, such as a group's dots: well under any text, and still
    /// 3:1 on the ground, as marks that tell something need (WCAG 1.4.11).
    static let faint = dynamic(white(0.38), black(0.44))
    /// A conversation's dot once it is done, and once quiet two days: quieter than the marks
    /// that tell something, as these ask for nothing; the dot is there so every row ends alike.
    static let dotDone = dynamic(white(0.30), black(0.30))
    static let dotQuiet = dynamic(white(0.14), black(0.14))
    #if os(macOS)
    static let solid = dynamic(hex(0xF2F2F2), hex(0x1D1D1F))
    #else
    /// The one filled control, such as send: on the phone's black a near-white disc outshines all
    /// the text, so it is a mid gray, still 6.9:1 on the composer's glass and under its ink.
    static let solid = dynamic(hex(0x9E9E9E), hex(0x5E5E60))
    #endif
    /// The phone's composer glass as it shows over the conversation's plain ground: what the photo
    /// row's pictures turn into at the Harness panel's right end.
    static let glassTone = dynamic(hex(0x292929), hex(0xFAFAFA))
    /// The phone's subagent cards: the conversation's own ground with the Mac's cards' 5% raise,
    /// so their text reads as the page's does; the conversation dimmed under them while they show.
    static let deckCard = dynamic(hex(0x0D0D0E), hex(0xFFFFFF))
    static let deckDim = dynamic(black(0.62), black(0.22))
    /// A group's card in the phone's settings, on its ground: over the bubbles' and the chosen
    /// row's fills, as it holds rows of its own.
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
    /// Words found in the conversation, and the one being looked at.
    static let find = dynamic(hex(0xE9B872, alpha: 0.45), hex(0xE9B872, alpha: 0.35))
    /// The one being looked at: a solid fill under dark text, apart from the rest at a glance.
    static let findCurrent = dynamic(hex(0xE9B872), hex(0xE9B872))
    static let findCurrentText = dynamic(hex(0x1A1408), hex(0x1A1408))
    /// Lines a change added or removed, as faint tints behind the text.
    static let added = dynamic(hex(0x5FB878, alpha: 0.14), hex(0x2E8B57, alpha: 0.12))
    static let removed = dynamic(hex(0xE0685F, alpha: 0.14), hex(0xC0392B, alpha: 0.10))
    /// Code: keywords, strings, numbers and comments, in quiet tones (after Rosé Pine).
    static let codeKeyword = dynamic(hex(0xC4A7E7), hex(0x7E6A9E))
    static let codeString = dynamic(hex(0x9CCFD8), hex(0x3E7C87))
    static let codeNumber = dynamic(hex(0xEBBCBA), hex(0xB4635E))
    #if os(macOS)
    static let codeComment = dynamic(white(0.38), black(0.50))
    #else
    static let codeComment = dynamic(white(0.41), black(0.50))
    #endif
    /// The counts of added and removed lines beside a change.
    static let addedText = dynamic(hex(0x7CC48E, alpha: 0.85), hex(0x2E8B57))
    static let removedText = dynamic(hex(0xE58A82, alpha: 0.85), hex(0xC0392B))
    /// A failed step, its icon and its count: the removed lines' red, the steps' lines keeping one red.
    static let stepFail = removedText

    // MARK: Type (Mac: 11 · 12 · 13 · 14 scaled by FontScale; touch: 13 · 13 · 15 · 17)

    nonisolated static var fontScale: CGFloat { FontScale.current }
    private nonisolated static func scaled(_ value: CGFloat) -> CGFloat { (value * fontScale * 2).rounded() / 2 }
    private nonisolated static func scaledLine(_ value: CGFloat) -> CGFloat { (value * fontScale).rounded() }

    #if os(macOS)
    nonisolated static var capSize: CGFloat { scaled(11) }
    nonisolated static var metaSize: CGFloat { scaled(12) }
    nonisolated static var uiSize: CGFloat { scaled(13) }
    nonisolated static var readSize: CGFloat { scaled(14) }
    /// Reading line height (1.71 of the reading size: Chinese text needs more room between lines
    /// than Latin); the transcript's spacing is built from it, as Claude's is from its body line.
    nonisolated static var readLine: CGFloat { scaledLine(24) }
    nonisolated static var metaLine: CGFloat { scaledLine(18) }
    nonisolated static var codeLine: CGFloat { scaledLine(18) }
    nonisolated static var tableLine: CGFloat { scaledLine(20) }
    /// The time, speed and size on media.
    nonisolated static var mediaSize: CGFloat { scaled(11) }
    #else
    static let capSize: CGFloat = 13
    static let metaSize: CGFloat = 13
    static let uiSize: CGFloat = 15
    static let readSize: CGFloat = 17
    static let readLine: CGFloat = 26
    static let metaLine: CGFloat = 18
    static let codeLine: CGFloat = 18
    static let tableLine: CGFloat = 22
    static let mediaSize: CGFloat = 12
    #endif

    /// A row stepped back: in a list, a conversation of a machine not shown; a message waiting in
    /// the queue.
    static let dimmed: CGFloat = 0.55

    static func ui(_ weight: PlatformFont.Weight = .regular) -> PlatformFont { .systemFont(ofSize: uiSize, weight: weight) }
    static func meta(_ weight: PlatformFont.Weight = .regular) -> PlatformFont { .systemFont(ofSize: metaSize, weight: weight) }
    static func read(_ weight: PlatformFont.Weight = .regular) -> PlatformFont { .systemFont(ofSize: readSize, weight: weight) }
    static var mono: PlatformFont { .monospacedSystemFont(ofSize: metaSize, weight: .regular) }

    // MARK: Layout

    #if os(macOS)
    static let sidebarWidth: CGFloat = 248
    /// The window's top row (window buttons, search, title); the columns start their content under it.
    static let topBar: CGFloat = 52
    /// The reading column; 720 at 100%, growing or shrinking gently with text scale so larger text
    /// keeps a comfortable line length (and clamped to the window's room).
    nonisolated static var column: CGFloat { (720 * (1 + (fontScale - 1) * 0.65)).rounded() }
    static let columnMargin: CGFloat = 32
    nonisolated static var row: CGFloat { max(26, scaledLine(30)) }
    nonisolated static var label: CGFloat { max(24, scaledLine(28)) }
    /// The chevron's line under a folded group.
    static let fold: CGFloat = 20
    static let control: CGFloat = 28
    static let iconSize: CGFloat = 14
    nonisolated static var stepIcon: CGFloat { max(14, scaledLine(14)) }
    /// The box a list row's mark (a folder, a chat's bubble) stands in, before its words.
    nonisolated static var markBox: CGFloat { max(14, scaledLine(14)) }
    /// A system symbol's point size by where it stands in the main window: beside a row's or a
    /// label's words; a control of its own in a row, such as the sidebar's foot; the top row's are
    /// set by what they draw (`SidebarTop.size(of:)`, about 14 across). Other pages keep their own
    /// until they are looked at.
    nonisolated static var symbolBeside: CGFloat { scaled(11) }
    static let symbolRow: CGFloat = 13
    /// The row of an answer's actions: copy, branch, translate, its time.
    nonisolated static var actionsHeight: CGFloat { max(24, scaledLine(24)) }
    /// A settings row's least height, one line, and a card's inner edge, its corner's radius.
    static let settingsRow: CGFloat = 40
    static let rowPad: CGFloat = 16
    /// The corner the system gives a window with a toolbar on macOS 27: a continuous curve of
    /// this radius, measured from the window's own outline and from the rim the system draws on
    /// screen (2026-11-30, at 2x), as Apple gives no number and AppKit no way to read it. The
    /// ground rounds to it going into and out of full screen, so the corners do not jump at
    /// either end.
    static let windowCorner: CGFloat = 16
    /// The sidebar, 8 points in from the window's edges (`SidebarController`): concentric with the
    /// window's corner, as the user chose (2026-11-30) once one corner with the window's read a
    /// size smaller across the gap. The cards and the settings' list keep the window's own.
    static let sidebarCorner: CGFloat = windowCorner - 8
    /// One corner for every container of content: your messages, the composer, request cards,
    /// the folder card, the settings' cards.
    static let cardRadius: CGFloat = 16
    static let bubblePadding = PlatformInsets(top: 10, left: 14, bottom: 10, right: 14)
    static let codeRadius: CGFloat = 12
    /// The corner of a fill under the pointer or a chosen thing, by its height: 8 from the
    /// controls' 28 up, 6 under it.
    static func fillRadius(_ height: CGFloat) -> CGFloat { height >= control ? 8 : 6 }
    #else
    /// The reading column: the screen's width less its margins, at most 720 on a wide screen.
    static let column: CGFloat = 720
    static let columnMargin: CGFloat = 16
    /// The least a finger is given: rows and buttons.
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
    /// A round button floating over the content, such as back.
    static let floatButton: CGFloat = 44
    #endif
    static let bubbleMaxShare: CGFloat = 0.85
    /// Code blocks longer than this fold, with a line to open them.
    static let codeFoldLines = 40

    /// Space above a row: half a line between blocks, a line before a heading and a quarter after
    /// it, three quarters from a message to its answer, one and a half between exchanges.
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

    // MARK: Motion

    /// Panels and overlays appearing.
    static let quickDuration: TimeInterval = 0.2
    /// The window's frame, its corners and its ground move together going into or out of full
    /// screen.
    static var transitionTiming: CAMediaTimingFunction { CAMediaTimingFunction(name: .easeInEaseOut) }

    // MARK: Helpers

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
    /// A sheet's title: above its rows' words, as a page's title is.
    #if os(macOS)
    static var orzenSheetTitle: Font { Font.system(size: (15 * Theme.fontScale * 2).rounded() / 2, weight: .semibold) }
    #else
    static var orzenSheetTitle: Font { Font.system(size: 17, weight: .semibold) }
    #endif
}
