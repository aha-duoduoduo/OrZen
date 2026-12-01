import SwiftUI

/// A checkbox in the app's grays, never the system's accent blue, as color is kept for what waits
/// for the user: a small rounded box, filled with the one filled control's color when on.
struct CheckToggleStyle: ToggleStyle {
    func makeBody(configuration: Configuration) -> some View {
        Button { configuration.isOn.toggle() } label: {
            HStack(spacing: 7) {
                ZStack {
                    RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                        .fill(Color(configuration.isOn ? Theme.solid : .clear))
                    RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                        .strokeBorder(Color(Theme.t3), lineWidth: 1)
                        .opacity(configuration.isOn ? 0 : 1)
                    Image(systemName: "checkmark")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(Color(Theme.solidInk))
                        .opacity(configuration.isOn ? 1 : 0)
                }
                .frame(width: 14, height: 14)
                configuration.label
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityRepresentation { Toggle(isOn: configuration.$isOn) { configuration.label } }
    }
}
