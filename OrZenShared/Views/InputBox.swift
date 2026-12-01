import SwiftUI

/// A text field's box as the app draws its own: a thin line around, no fill, the placeholder in
/// the composer's gray (a field's own prompt comes out lighter).
struct InputBox: ViewModifier {
    var placeholder: String
    var empty: Bool
    /// Nil for a box of several lines, sized by its content.
    var height: CGFloat? = 30

    func body(content: Content) -> some View {
        content
            .background(alignment: height == nil ? .topLeading : .leading) {
                if empty {
                    Text(verbatim: placeholder).foregroundStyle(Color(Theme.t3)).allowsHitTesting(false).accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, height == nil ? 8 : 0)
            .frame(height: height)
            .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Color(Theme.line), lineWidth: 1))
    }
}

extension View {
    func inputBox(_ placeholder: String = "", empty: Bool, height: CGFloat? = 30) -> some View {
        modifier(InputBox(placeholder: placeholder, empty: empty, height: height))
    }
}
