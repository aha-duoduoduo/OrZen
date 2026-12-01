import AppKit
import OrZenKit
import SwiftUI

extension DetailController {
    // MARK: Translating chosen words

    /// Chosen words put into Chinese, in a popover beside the text they came from.
    /// A passage of the transcript into the composer as a quote.
    func quote(_ passage: String) { composer.quote(passage) }

    /// Puts a passage into Chinese beside where it was chosen; nil while no machine translates.
    var translate: ((String, NSView?) -> Void)? {
        guard shown?.translator != nil else { return nil }
        return { [weak self] passage, anchor in self?.translate(passage, beside: anchor) }
    }

    private func translate(_ passage: String, beside anchor: NSView?) {
        guard let translator = shown?.translator, let anchor else { return }
        let label = NSTextField(wrappingLabelWithString: String(localized: "翻译中…"))
        label.font = Theme.read()
        label.textColor = Theme.t2
        label.isSelectable = true
        let content = NSViewController()
        let container = NSView()
        container.addSubview(label)
        content.view = container
        let popover = NSPopover()
        popover.behavior = .transient
        popover.contentViewController = content
        func fit() {
            let width: CGFloat = 420
            let size = label.sizeThatFits(NSSize(width: width - 32, height: 2000))
            label.frame = NSRect(x: 16, y: 14, width: width - 32, height: ceil(size.height))
            popover.contentSize = NSSize(width: width, height: ceil(size.height) + 28)
        }
        fit()
        let chosen = (anchor as? NSTextView).map { view -> NSRect in
            guard let layout = view.layoutManager, let container = view.textContainer else { return view.bounds }
            let glyphs = layout.glyphRange(forCharacterRange: view.selectedRange(), actualCharacterRange: nil)
            let rect = layout.boundingRect(forGlyphRange: glyphs, in: container).offsetBy(dx: view.textContainerOrigin.x, dy: view.textContainerOrigin.y)
            return rect.isEmpty ? view.bounds : rect
        } ?? anchor.bounds
        popover.show(relativeTo: chosen, of: anchor, preferredEdge: .maxY)
        Task {
            do {
                label.stringValue = try await translator.translate(passage, conversationId: nil)
                label.textColor = Theme.t1
            } catch {
                label.stringValue = String(localized: "翻译失败：\(error.localizedDescription)")
            }
            fit()
        }
    }
}
