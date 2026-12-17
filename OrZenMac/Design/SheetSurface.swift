import SwiftUI

struct SheetSurface: ViewModifier {
    func body(content: Content) -> some View {
        content.padding(24).presentationBackground(Color(Theme.sheet))
    }
}

extension View {
    func sheetSurface() -> some View { modifier(SheetSurface()) }
}
