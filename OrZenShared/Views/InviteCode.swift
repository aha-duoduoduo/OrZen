import CoreImage.CIFilterBuiltins
import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// An invitation's QR code, drawn module by module so it takes the app's own colors: dark on a
/// light card, or light straight on the dark ground (the system's scanner reads both). Its frame
/// holds the quiet margin scanners need, four modules on each side, as well as the code: in the
/// ground's color, so nothing drawn beside it comes closer.
struct InviteCode: View {
    var text: String
    var ink: Color

    var body: some View {
        let grid = Self.modules(text)
        Canvas { context, size in
            guard let grid, !grid.isEmpty else { return }
            let side = min(size.width, size.height) / CGFloat(grid.count + 2 * Self.margin)
            let inset = side * CGFloat(Self.margin)
            var path = Path()
            for (y, row) in grid.enumerated() {
                for (x, on) in row.enumerated() where on {
                    path.addRect(CGRect(x: inset + CGFloat(x) * side, y: inset + CGFloat(y) * side, width: side, height: side))
                }
            }
            context.fill(path, with: .color(ink))
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityLabel(Text("邀请二维码"))
    }

    /// The quiet margin around the code, in modules, as the standard asks.
    static let margin = 4

    /// The code's modules, row by row, without the generator's own margin.
    static func modules(_ text: String) -> [[Bool]]? {
        if let cached = cache[text] { return cached }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        // The lowest: each level up adds modules, an invitation's link 65 a side at L, 77 at M, and
        // in the same frame smaller modules read worse (2026-11-30, Vision on a code made blurred,
        // smaller and slanted as a camera sees it: 8 of 8 at L, 1 of 8 at M). A screen is not torn
        // or smudged as print is.
        filter.correctionLevel = "L"
        guard let output = filter.outputImage,
              let image = CIContext().createCGImage(output, from: output.extent) else { return nil }
        let width = image.width, height = image.height
        var pixels = [UInt8](repeating: 0, count: width * height)
        guard let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                                      space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let all = (0..<height).map { y in (0..<width).map { x in pixels[y * width + x] < 128 } }
        let rows = all.indices.filter { all[$0].contains(true) }
        let columns = (0..<width).filter { x in all.contains { $0[x] } }
        guard let top = rows.first, let bottom = rows.last, let left = columns.first, let right = columns.last else { return nil }
        let grid = all[top...bottom].map { Array($0[left...right]) }
        cache[text] = grid
        return grid
    }

    @MainActor private static var cache: [String: [[Bool]]] = [:]
}

/// How long an invitation still holds, counted down from when it was made: "9:41 后过期 · 仅可使用一次".
struct InviteExpiry: View {
    var made: Date
    static let length: TimeInterval = 600

    var body: some View {
        TimelineView(.periodic(from: made, by: 1)) { timeline in
            let left = max(0, Int(made.addingTimeInterval(Self.length).timeIntervalSince(timeline.date).rounded(.up)))
            let time = "\(left / 60):" + String(format: "%02d", left % 60)
            Text(String(localized: "\(time) 后过期 · 仅可使用一次")).monospacedDigit()
        }
    }
}

/// The invitation being shown (docs/connection.md): made as it opens, left on the machines reached
/// now, and made again when it runs out while still shown. Its QR code is drawn light straight on
/// the dark, the new device scans it; its link is copied or shared to a Mac.
@MainActor @Observable
final class InvitationState {
    var link: URL?
    var made = Date()
    var error: String?
    var copied = false

    /// Makes one, and a new one each time it runs out, for as long as the task that calls it lasts.
    func keep(_ app: AppModel) async {
        while !Task.isCancelled {
            do {
                if let sample = Self.sample { link = sample } else { link = try await Invite.make(app).link(scheme: Identity.urlScheme) }
                made = Date()
                error = nil
            } catch {
                self.error = error.localizedDescription
                return
            }
            try? await Task.sleep(for: .seconds(InviteExpiry.length))
        }
    }

    /// A test build's made-up link of an invitation's length (`-OrZenInviteSample <link>`): the page
    /// without an owner's key or a machine.
    static var sample: URL? {
        #if ORZEN_TEST_HOOKS
        UserDefaults.standard.string(forKey: "OrZenInviteSample").flatMap(URL.init(string:))
        #else
        nil
        #endif
    }

    /// The code; while it is made, or failed, a space of its size.
    func code(side: CGFloat) -> some View {
        ZStack {
            if let link {
                InviteCode(text: link.absoluteString, ink: Color(Theme.t1))
            } else if let error {
                Text(error).font(.system(size: Theme.metaSize)).foregroundStyle(Color(Theme.fail)).multilineTextAlignment(.center)
            } else {
                ProgressView()
            }
        }
        .frame(width: side, height: side)
    }

    var terms: some View {
        Group {
            if link != nil { InviteExpiry(made: made) } else { Text("有效期 10 分钟 · 仅可使用一次") }
        }
        .font(.system(size: Theme.metaSize)).foregroundStyle(Color(Theme.t3))
    }

    func copy() {
        guard let link else { return }
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(link.absoluteString, forType: .string)
        #else
        UIPasteboard.general.string = link.absoluteString
        #endif
        copied = true
        Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
    }

    var copyButton: some View {
        CardButton(title: copied ? String(localized: "已拷贝") : String(localized: "拷贝链接"), style: .soft) { [self] in copy() }
            .disabled(link == nil)
    }

    /// Drawn as CardButton's quiet one, beside the copy.
    @ViewBuilder var shareButton: some View {
        if let link {
            ShareLink(item: link) {
                #if os(macOS)
                Text("分享…").font(.orzenMeta).foregroundStyle(Color(Theme.t1))
                    .padding(.horizontal, 12).frame(height: Theme.control)
                    .background(Color(Theme.sel), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                #else
                Text("分享…").font(.system(size: Theme.uiSize)).foregroundStyle(Color(Theme.t1))
                    .padding(.horizontal, 18).frame(height: Theme.row)
                    .background(Color(Theme.sel), in: Capsule())
                #endif
            }
            .buttonStyle(.plain)
        }
    }
}
