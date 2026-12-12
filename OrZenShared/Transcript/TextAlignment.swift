#if os(macOS)
import AppKit
#else
import UIKit
#endif
import OrZenKit

extension TableAlignment {
    var text: NSTextAlignment {
        switch self {
        case .leading: .natural
        case .center: .center
        case .trailing: .right
        }
    }
}

extension NSMutableAttributedString {
    /// Sets its paragraphs to a side, the rest of their style kept.
    func align(_ alignment: TableAlignment) {
        guard alignment != .leading else { return }
        enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: length)) { value, range, _ in
            guard let style = (value as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle else { return }
            style.alignment = alignment.text
            addAttribute(.paragraphStyle, value: style, range: range)
        }
    }
}
