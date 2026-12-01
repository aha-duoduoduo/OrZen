import CoreGraphics

/// Whether a line of the transcript opens something, decided in one place for both apps: the
/// turn's line and most steps always do; a line that opens only when cut short (a settings change,
/// a long name) does while its text does not fit, and once open, to close again. The quiet mark
/// to the conversation a line names takes room after the text too. A line shows its chevron, and
/// answers a click or a tap, only while it opens.
struct LineOpening: Equatable {
    /// The room the mark to the line's conversation takes after its text.
    static let goToRoom: CGFloat = 20

    var whenCut = false
    var open = false
    var goesTo = false

    /// With `room` for the text after the glyph, up to the column's end.
    func opens(textWidth: CGFloat, room: CGFloat) -> Bool {
        !whenCut || open || textWidth > room - (goesTo ? Self.goToRoom : 0)
    }
}
