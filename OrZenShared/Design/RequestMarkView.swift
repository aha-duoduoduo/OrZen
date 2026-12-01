import SwiftUI

/// The request card's mark as the card shows it.
extension RequestMark: View {
    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: Theme.metaSize + 1, weight: .medium))
            .foregroundStyle(Color(Theme.t2))
            .frame(width: 18, height: 18)
            .accessibilityHidden(true)
    }
}
