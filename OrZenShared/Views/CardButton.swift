import SwiftUI

/// A button on a card or sheet, drawn the same on both: a rounded box on the Mac, a capsule a
/// finger's height on the phone.
struct CardButton: View {
    /// The quiet one, the main one, and one that removes something. `lead`: the one way on of a page
    /// with nothing else to press, such as the first start's 开始; on the phone, whose main one is a
    /// mid gray, it is near-white so it never reads as unavailable; on the Mac it is the main one.
    enum Style { case soft, solid, lead, danger }
    var title: String
    var hint: String?
    var style: Style
    /// Across the card, one of a column.
    var wide = false
    /// Return or Escape in a sheet: the main button and the way out.
    var shortcut: KeyboardShortcut? = nil
    /// In a settings row, as tall as the menus and switches beside it.
    var small = false
    var action: () -> Void
    @Environment(\.isEnabled) private var isEnabled

    /// The keys that press the main button, said beside it where there is a keyboard.
    #if os(macOS)
    static let returnHint: String? = "⌘↩"
    #else
    static let returnHint: String? = nil
    #endif

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text(title).fontWeight(filled ? .medium : .regular)
                if let hint { Text(hint).opacity(0.55) }
            }
            .font(.system(size: Self.fontSize))
            .foregroundStyle(Color(!isEnabled ? Theme.t3 : filled ? Theme.solidInk : style == .danger ? Theme.fail : Theme.t1))
            .padding(.horizontal, small ? 10 : filled ? Self.padding + 2 : Self.padding)
            .frame(maxWidth: wide ? .infinity : nil)
            .frame(height: small ? max(24, Theme.metaLine + 6) : Self.height)
            // Not yet usable, any button is drawn as the quiet one with third-gray words, as the
            // app's other unavailable controls are: plainly waiting, still read.
            .background(Color(!isEnabled || !filled ? Theme.sel : fill), in: shape)
            .contentShape(Rectangle())
        }
        .buttonStyle(Pressing())
        .keyboardShortcut(shortcut)
        // VoiceOver says its name; the key that also presses it is a hint, not part of the name.
        .accessibilityLabel(title)
        .accessibilityHint(hint ?? "")
    }

    private var filled: Bool { style == .solid || style == .lead }

    #if os(macOS)
    private var fill: NSColor { Theme.solid }
    #else
    private var fill: UIColor { style == .lead ? Theme.t1 : Theme.solid }
    #endif

    // A touch button is a capsule a finger's height, its words the size of the controls'.
    #if os(macOS)
    private static var fontSize: CGFloat { Theme.metaSize }
    private static var height: CGFloat { max(Theme.control, Theme.metaLine + 10) }
    private static let padding: CGFloat = 12
    /// The Mac's fill corner by height (`Theme.fillRadius`): 6 under the controls' 28, 8 from it.
    private var shape: some Shape { RoundedRectangle(cornerRadius: small ? 6 : 8, style: .continuous) }
    #else
    private static let fontSize = Theme.uiSize
    private static let height = Theme.row
    private static let padding: CGFloat = 18
    private var shape: some Shape { Capsule() }
    #endif

    /// Dims a little while pressed; disabled, it is drawn as above, not dimmed again.
    private struct Pressing: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View {
            configuration.label.opacity(configuration.isPressed ? 0.75 : 1)
        }
    }
}
