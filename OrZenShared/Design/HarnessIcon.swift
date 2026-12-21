#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// The mark of each harness, one solid color: Claude Code's spark, Codex's own mark (not
/// OpenAI's), Pi's pixel π, Antigravity's arch, OpenCode's frame, DeepSeek's whale, and opposing
/// arrows for harnesses borrowed from another machine. Drawn from vector paths, sized to the place they go. The spark and the Codex mark are MonoCode's paths (MIT,
/// 参考/monocode/src/assets/providers); Pi's grid is its logo in `pi-logo.ts`; Antigravity's is
/// the outline of its own mark, from the site's icon (antigravity.google/favicon.svg, its colors left
/// out), in place of an even arch drawn from memory (2026-11-25).
@MainActor
enum HarnessIcon {
    #if os(macOS)
    static func image(agent: String, size: CGFloat, color: NSColor) -> NSImage {
        let key = "\(agent)/\(size)/\(color.hashValue)"
        if let cached = cache[key] { return cached }
        let image = NSImage(size: NSSize(width: size, height: size), flipped: true) { rect in
            guard let context = Drawing.context else { return false }
            context.setFillColor(color.cgColor)
            context.setStrokeColor(color.cgColor)
            draw(agent: agent, in: rect, context: context)
            return true
        }
        image.accessibilityDescription = agent
        cache[key] = image
        return image
    }
    #else
    static func image(agent: String, size: CGFloat) -> UIImage {
        let key = "\(agent)/\(size)"
        if let cached = cache[key] { return cached }
        let image = UIGraphicsImageRenderer(size: CGSize(width: size, height: size)).image { context in
            context.cgContext.setFillColor(UIColor.black.cgColor)
            context.cgContext.setStrokeColor(UIColor.black.cgColor)
            draw(agent: agent, in: context.format.bounds, context: context.cgContext)
        }.withRenderingMode(.alwaysTemplate)
        image.accessibilityLabel = agent
        cache[key] = image
        return image
    }
    #endif

    private static var cache: [String: PlatformImage] = [:]

    private static func draw(agent: String, in rect: CGRect, context: CGContext) {
        switch agent {
        case "claude-code":
            fill(spark, in: rect, context: context)
        case "codex":
            fill(codexMark, in: rect, context: context)
        case "pi":
            piGrid(in: rect.insetBy(dx: rect.width * 0.07, dy: rect.height * 0.07), context: context)
        case "antigravity":
            fill(antigravityMark, in: rect.insetBy(dx: rect.width * 0.02, dy: rect.height * 0.02), context: context)
        case "opencode":
            openCodeMark(in: rect.insetBy(dx: rect.width * 0.06, dy: rect.height * 0.06), context: context)
        case "deepseek":
            fill(deepSeekMark, in: rect, context: context)
        case "borrowed":
            borrowedMark(in: rect.insetBy(dx: rect.width * 0.08, dy: rect.height * 0.1), context: context)
        default:
            context.fillEllipse(in: rect.insetBy(dx: rect.width * 0.22, dy: rect.height * 0.22))
        }
    }

    private static func fill(_ path: CGPath, in rect: CGRect, context: CGContext) {
        let box = path.boundingBoxOfPath
        guard box.width > 0, box.height > 0 else { return }
        let scale = min(rect.width / box.width, rect.height / box.height)
        context.saveGState()
        context.translateBy(x: rect.midX - box.midX * scale, y: rect.midY - box.midY * scale)
        context.scaleBy(x: scale, y: scale)
        context.addPath(path)
        context.fillPath()
        context.restoreGState()
    }

    /// OpenCode's mark as its own icon draws it: a tall frame open over a filled lower half, the
    /// half its lighter shade (packages/ui/src/assets/favicon/favicon.svg, 2026-12-03).
    private static func openCodeMark(in rect: CGRect, context: CGContext) {
        let unit = min(rect.width / 256, rect.height / 320)
        let frame = CGRect(x: rect.midX - 128 * unit, y: rect.midY - 160 * unit, width: 256 * unit, height: 320 * unit)
        let inner = CGRect(x: frame.minX + 64 * unit, y: frame.minY + 64 * unit, width: 128 * unit, height: 192 * unit)
        context.addRect(frame)
        context.addRect(inner)
        context.fillPath(using: .evenOdd)
        context.saveGState()
        context.setAlpha(0.45)
        context.fill(CGRect(x: inner.minX, y: inner.minY + 64 * unit, width: inner.width, height: 128 * unit))
        context.restoreGState()
    }

    private static func borrowedMark(in rect: CGRect, context: CGContext) {
        let stroke = max(1.2, min(rect.width, rect.height) * 0.13)
        let inset = stroke / 2
        let left = rect.minX + inset
        let right = rect.maxX - inset
        let topY = rect.minY + rect.height * 0.28
        let bottomY = rect.minY + rect.height * 0.72
        let head = min(rect.width, rect.height) * 0.24
        context.saveGState()
        context.setLineWidth(stroke)
        context.setLineCap(.round)
        context.setLineJoin(.round)
        // Upper arrow pointing right
        context.move(to: CGPoint(x: left, y: topY))
        context.addLine(to: CGPoint(x: right, y: topY))
        context.move(to: CGPoint(x: right - head, y: topY - head))
        context.addLine(to: CGPoint(x: right, y: topY))
        context.addLine(to: CGPoint(x: right - head, y: topY + head))
        // Lower arrow pointing left
        context.move(to: CGPoint(x: right, y: bottomY))
        context.addLine(to: CGPoint(x: left, y: bottomY))
        context.move(to: CGPoint(x: left + head, y: bottomY - head))
        context.addLine(to: CGPoint(x: left, y: bottomY))
        context.addLine(to: CGPoint(x: left + head, y: bottomY + head))
        context.strokePath()
        context.restoreGState()
    }

    private static func piGrid(in rect: CGRect, context: CGContext) {
        let cells = [(0, 0), (1, 0), (2, 0), (0, 1), (2, 1), (0, 2), (1, 2), (3, 2), (0, 3), (3, 3)]
        let cell = min(rect.width, rect.height) / 4
        let side = cell * 0.82
        for (column, row) in cells {
            let dot = CGRect(x: rect.minX + CGFloat(column) * cell + (cell - side) / 2, y: rect.minY + CGFloat(row) * cell + (cell - side) / 2, width: side, height: side)
            context.addPath(CGPath(roundedRect: dot, cornerWidth: side * 0.22, cornerHeight: side * 0.22, transform: nil))
        }
        context.fillPath()
    }

    private static let spark = VectorPath.parse(
        "M5.684 19.285L11.397 16.095L11.484 15.805L11.397 15.66H11.107L10.15 15.602L6.902 15.515L4.06 15.37L1.305 15.22" +
        "5L0.609 15.08L0 14.21L0.058 13.775L0.638 13.398L1.479 13.456L3.306 13.601L6.061 13.775L8.062 13.891L11.02 14.2" +
        "39H11.484L11.542 14.036L11.397 13.92L11.281 13.804L8.41 11.89L5.336 9.86L3.712 8.671L2.842 8.091L2.407 7.511L2" +
        ".233 6.293L3.016 5.423L4.089 5.51L4.35 5.568L5.423 6.409L7.743 8.178L10.73 10.44L11.165 10.788L11.339 10.672L1" +
        "1.368 10.585L11.165 10.266L9.57 7.25L7.83 4.234L7.047 2.987L6.844 2.233C6.757 1.943 6.728 1.653 6.728 1.363L7." +
        "598 0.145L8.12 0L9.338 0.174L9.802 0.58L10.556 2.32L11.745 5.017L13.63 8.671L14.21 9.773L14.5 10.759L14.587 11" +
        ".049H14.79V10.904L14.935 8.816L15.225 6.293L15.515 3.045L15.602 2.117L16.066 1.015L16.936 0.435L17.69 0.754L18" +
        ".27 1.595L18.183 2.117L17.864 4.35L17.11 7.859L16.675 10.237H16.936L17.226 9.918L18.415 8.352L20.416 5.858L21." +
        "286 4.843L22.33 3.77L22.997 3.248H24.244L25.143 4.611L24.737 6.032L23.461 7.656L22.388 9.019L20.851 11.078L19." +
        "923 12.731L20.01 12.847H20.213L23.693 12.093L25.549 11.774L27.753 11.397L28.768 11.861L28.884 12.325L28.478 13" +
        ".311L26.1 13.891L23.316 14.471L19.169 15.428L19.111 15.457L19.169 15.544L21.025 15.718L21.837 15.776H23.809L27" +
        ".463 16.066L28.42 16.646L28.971 17.429L28.884 18.009L27.405 18.763L25.433 18.299L20.793 17.197L19.227 16.82H18" +
        ".995V16.936L20.329 18.241L22.736 20.416L25.81 23.229L25.955 23.925L25.578 24.505L25.172 24.447L22.504 22.417L2" +
        "1.46 21.547L19.14 19.575H18.995V19.778L19.517 20.561L22.359 24.824L22.504 26.129L22.301 26.535L21.547 26.825L2" +
        "0.764 26.651L19.082 24.331L17.342 21.721L15.979 19.343L15.834 19.459L14.993 28.217L14.616 28.652L13.746 29L13." +
        "021 28.42L12.615 27.55L13.021 25.752L13.485 23.432L13.862 21.576L14.21 19.285L14.413 18.531V18.473H14.21L12.47" +
        " 20.88L9.86 24.447L7.772 26.651L7.279 26.854L6.409 26.419L6.496 25.607L6.96 24.94L9.86 21.228L11.6 18.937L12.7" +
        "6 17.603L12.731 17.458H12.644L4.988 22.446L3.625 22.62L3.045 22.04L3.103 21.17L3.393 20.88L5.713 19.285H5.684Z")

    /// Antigravity's mark as its site draws it (antigravity.google/favicon.svg): a bell-shaped arch
    /// whose feet thin and turn out, slightly uneven, as a hand drew it.
    /// DeepSeek's whale, from the DeepSeek Harness site's icon (website/public/favicon.svg): its
    /// outline and the arc of its belly, without the eye (the user's choice, 2026-12-03).
    private static let deepSeekMark = VectorPath.parse("M48.8354 10.0479C48.3232 9.79199 48.1025 10.2798 47.8032 10.5278C47.7007 10.6079 47.6143 10.7119 47.5273 10.8076C46.7793 11.624 45.9048 12.1597 44.7622 12.0957C43.0923 12 41.666 12.5356 40.4058 13.8398C40.1377 12.2319 39.2476 11.272 37.8926 10.6558C37.1836 10.3359 36.4668 10.0156 35.9702 9.31982C35.6235 8.82373 35.5293 8.27197 35.356 7.72754C35.2456 7.3999 35.1353 7.06396 34.7651 7.00781C34.3633 6.94385 34.2056 7.2876 34.0479 7.57568C33.418 8.75195 33.1733 10.0479 33.1973 11.3599C33.2524 14.312 34.4736 16.6641 36.8999 18.3359C37.1758 18.5278 37.2466 18.7197 37.1597 19C36.9946 19.5757 36.7974 20.1357 36.624 20.7119C36.5137 21.0801 36.3486 21.1597 35.9624 21C34.6309 20.4321 33.481 19.5918 32.4644 18.5757C30.7393 16.8721 29.1792 14.9917 27.2334 13.52C26.7764 13.1758 26.3193 12.856 25.8467 12.5518C23.8618 10.584 26.1069 8.96777 26.627 8.77588C27.1704 8.57568 26.8159 7.8877 25.0591 7.896C23.3022 7.90381 21.6953 8.50391 19.647 9.30371C19.3477 9.42383 19.0322 9.51172 18.7095 9.58398C16.8501 9.22363 14.9199 9.14355 12.9033 9.37598C9.10596 9.80762 6.07275 11.6396 3.84326 14.7681C1.16455 18.5278 0.53418 22.7998 1.30664 27.2559C2.11768 31.9521 4.46582 35.8398 8.07373 38.8799C11.8159 42.0322 16.1255 43.5762 21.041 43.2803C24.0269 43.104 27.3516 42.6963 31.1016 39.4561C32.0469 39.936 33.0396 40.1279 34.686 40.272C35.9546 40.3921 37.1758 40.208 38.1211 40.0078C39.6021 39.688 39.4995 38.2881 38.9639 38.0322C34.623 35.9678 35.5762 36.8081 34.71 36.1279C36.9155 33.4639 40.2402 30.6958 41.54 21.728C41.6426 21.0161 41.5557 20.5679 41.54 19.9917C41.5322 19.6396 41.6108 19.5039 42.0049 19.4639C43.0923 19.3359 44.1479 19.0317 45.1167 18.4878C47.9292 16.9199 49.064 14.3438 49.3315 11.2559C49.3711 10.7837 49.3237 10.2959 48.8354 10.0479ZM24.3262 37.8398C20.1196 34.4639 18.0791 33.3521 17.2358 33.3999C16.4482 33.4482 16.5898 34.3682 16.7632 34.9678C16.9443 35.5601 17.1812 35.9683 17.5117 36.4878C17.7402 36.832 17.8979 37.3442 17.2832 37.728C15.9282 38.584 13.5728 37.4399 13.4624 37.3838C10.7207 35.7358 8.42822 33.5601 6.81348 30.584C5.25342 27.7197 4.34766 24.6479 4.19775 21.3677C4.1582 20.5757 4.38672 20.2959 5.15869 20.1519C6.17529 19.96 7.22314 19.9199 8.23926 20.0718C12.5327 20.7119 16.1885 22.6719 19.2529 25.7759C21.002 27.5439 22.3252 29.6558 23.6885 31.7202C25.1377 33.9121 26.6978 36 28.6831 37.7119C29.3843 38.312 29.9434 38.7681 30.479 39.104C28.8643 39.2881 26.1699 39.3281 24.3262 37.8398Z")

    private static let antigravityMark = VectorPath.parse(
        "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445" +
        "C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 " +
        "38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z")

    private static let codexMark = VectorPath.parse(
        "M10.0958 1.51649C11.1796 1.07057 12.3596 0.909459 13.5233 1.0485C15.0233 1.22099 16.3598 1.85848 17.5328 2.960" +
        "96C17.5478 2.97596 17.5688 2.98645 17.5883 2.99245C17.6095 2.99767 17.6316 2.99767 17.6528 2.99245C19.1778 2.5" +
        "9865 20.792 2.74439 22.2218 3.40495L22.2923 3.43794L22.4663 3.52344C23.963 4.28199 25.1304 5.56192 25.7483 7.1" +
        "2186C26.0619 7.88684 26.2178 8.68333 26.2208 9.51431C26.2434 10.1323 26.1757 10.7503 26.0199 11.3488C26.0122 1" +
        "1.379 26.0123 11.4106 26.0201 11.4408C26.028 11.471 26.0434 11.4987 26.0648 11.5213C26.9559 12.4317 27.5469 13" +
        ".5162 27.8394 14.7762C28.2729 16.9136 27.8289 18.8411 26.5089 20.5571L26.3049 20.8061C25.4306 21.8068 24.2831 " +
        "22.5304 23.0033 22.888C22.9756 22.8961 22.9501 22.9107 22.929 22.9305C22.9079 22.9503 22.8917 22.9748 22.8818 " +
        "23.002C22.5953 23.8285 22.3073 24.5365 21.7718 25.243C20.4218 27.0234 18.4388 28.0119 16.2053 27.9999C14.4248 " +
        "27.9909 12.8468 27.3399 11.4698 26.0469C11.4491 26.0275 11.4236 26.014 11.3959 26.0077C11.3682 26.0014 11.3394" +
        " 26.0025 11.3123 26.0109C10.7303 26.1984 10.1423 26.2254 9.50627 26.2179C8.49326 26.2098 7.49546 25.9707 6.588" +
        "75 25.519C5.63899 25.0483 4.81209 24.3627 4.17374 23.5165C3.94574 23.2135 3.71924 22.9285 3.55274 22.591C3.325" +
        "43 22.1279 3.1397 21.6455 2.99773 21.1495C2.69803 20.021 2.69081 18.8347 2.97673 17.7026C2.98614 17.6757 2.989" +
        "22 17.6469 2.98573 17.6186C2.9806 17.5908 2.96635 17.5655 2.94523 17.5466C2.25233 16.8453 1.72274 15.9997 1.39" +
        "423 15.0702C1.17575 14.4976 1.0487 13.8943 1.01772 13.2822C0.96323 12.4761 1.03458 11.6664 1.22922 10.8823C1.7" +
        "3473 9.21431 2.70223 7.90484 4.12874 6.95536C4.44674 6.74387 4.74824 6.57887 5.03024 6.46038C5.35275 6.32688 5" +
        ".67525 6.21438 5.99925 6.11988C6.0224 6.1127 6.04342 6.09991 6.06043 6.08263C6.07745 6.06536 6.08992 6.04415 6" +
        ".09675 6.02089C6.34277 5.13747 6.76584 4.31329 7.34026 3.59844C8.06436 2.67897 9.01345 1.96188 10.0958 1.51649" +
        "ZM15.3188 17.3636C15.075 17.3773 14.8457 17.4838 14.678 17.6612C14.5103 17.8386 14.4168 18.0735 14.4168 18.317" +
        "6C14.4168 18.5618 14.5103 18.7966 14.678 18.974C14.8457 19.1514 15.075 19.2579 15.3188 19.2716H20.7728C20.9026" +
        " 19.2789 21.0325 19.2596 21.1546 19.2149C21.2767 19.1703 21.3883 19.1012 21.4828 19.0119C21.5772 18.9226 21.65" +
        "25 18.815 21.7039 18.6956C21.7553 18.5762 21.7818 18.4476 21.7818 18.3176C21.7818 18.1876 21.7553 18.059 21.70" +
        "39 17.9396C21.6525 17.8203 21.5772 17.7126 21.4828 17.6233C21.3883 17.534 21.2767 17.4649 21.1546 17.4203C21.0" +
        "325 17.3756 20.9026 17.3564 20.7728 17.3636H15.3188ZM9.19276 10.3453C9.06296 10.1339 8.856 9.98123 8.61567 9.9" +
        "1965C8.37534 9.85806 8.12048 9.89237 7.90499 10.0153C7.6895 10.1382 7.53028 10.3402 7.461 10.5784C7.39172 10.8" +
        "166 7.41781 11.0724 7.53376 11.2918L9.44177 14.6277L7.54276 17.8316C7.47884 17.9395 7.43678 18.0588 7.419 18.1" +
        "829C7.40122 18.307 7.40805 18.4334 7.43911 18.5549C7.47017 18.6763 7.52485 18.7905 7.60003 18.8908C7.67521 18." +
        "9911 7.76941 19.0757 7.87726 19.1396C7.98511 19.2035 8.10449 19.2456 8.22859 19.2633C8.35269 19.2811 8.47908 1" +
        "9.2743 8.60054 19.2432C8.722 19.2122 8.83615 19.1575 8.93648 19.0823C9.03681 19.0071 9.12134 18.9129 9.18526 1" +
        "8.8051L11.3663 15.1227C11.4523 14.9776 11.4983 14.8123 11.4996 14.6437C11.5009 14.4751 11.4575 14.3091 11.3738" +
        " 14.1627L9.19276 10.3453Z")
}
