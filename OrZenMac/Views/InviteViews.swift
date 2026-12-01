import SwiftUI

/// An invitation to the owner's devices, opened in place under its row in the settings' device
/// group (docs/connection.md): the code light straight on the card, the new device scans it; its
/// link copied or shared to a Mac.
struct InviteInline: View {
    var app: AppModel
    @State private var invitation = InvitationState()

    var body: some View {
        // The code's quiet margin, dark as the card, stands in for most of the space beside it.
        HStack(alignment: .center, spacing: 14) {
            invitation.code(side: 148)
            VStack(alignment: .leading, spacing: 12) {
                Text("在新设备上扫描二维码，或打开邀请链接。").font(.orzenUI).foregroundStyle(Color(Theme.t1))
                invitation.terms
                HStack(spacing: 8) {
                    invitation.copyButton
                    invitation.shareButton
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.leading, Theme.rowPad - 8)
        .padding(.trailing, Theme.rowPad)
        .padding(.bottom, Theme.rowPad - 6)
        .task { await invitation.keep(app) }
    }
}
