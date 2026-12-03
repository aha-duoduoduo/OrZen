import AppKit

/// Passages quoted into the composer, above the text: each a card with the passage (two lines at
/// most, beside a gray bar), a field under it for the note on it, and a button to take it out.
@MainActor
final class QuoteTray: NSView, NSTextFieldDelegate {
    @MainActor private final class Card {
        let box = FillView(fill: Theme.raise, radius: 12)
        let bar = FillView(fill: Theme.quoteBar, radius: 1)
        let passage = NSTextField(wrappingLabelWithString: "")
        let note = NSTextField()
        let remove = NSButton()
        var quoteHeight: CGFloat = 0
    }

    private var cards: [Card] = []
    private(set) var quotes: [QuoteDraft] = []
    /// A note or a removal changed the quotes; the tray's height may have too.
    var onChange: (([QuoteDraft]) -> Void)?
    /// Return in a note: on to the message.
    var onReturn: (() -> Void)?
    private static let gap: CGFloat = 6
    private static var noteHeight: CGFloat { max(22, (22 * Theme.fontScale).rounded()) }

    override var isFlipped: Bool { true }

    var height: CGFloat {
        guard !cards.isEmpty else { return 0 }
        return cards.reduce(0) { $0 + Self.cardHeight($1) } + Self.gap * CGFloat(cards.count - 1)
    }

    private static func cardHeight(_ card: Card) -> CGFloat { 8 + card.quoteHeight + 4 + noteHeight + 8 }

    func show(_ quotes: [QuoteDraft], width: CGFloat) {
        guard quotes.map(\.id) != self.quotes.map(\.id) || quotes.map(\.text) != self.quotes.map(\.text) else {
            self.quotes = quotes
            return
        }
        self.quotes = quotes
        for card in cards { card.box.removeFromSuperview() }
        cards = quotes.map { quote in
            let card = Card()
            card.passage.maximumNumberOfLines = 2
            card.passage.lineBreakMode = .byTruncatingTail
            card.passage.cell?.truncatesLastVisibleLine = true
            card.note.stringValue = quote.note
            card.note.placeholderString = String(localized: "批注")
            card.note.isBordered = false
            card.note.drawsBackground = false
            card.note.focusRingType = .none
            card.note.textColor = Theme.t1
            card.note.delegate = self
            card.remove.isBordered = false
            card.remove.image = NSImage(systemSymbolName: "xmark", accessibilityDescription: String(localized: "去掉这段引用"))?
                .withSymbolConfiguration(.init(pointSize: 10, weight: .semibold))
            card.remove.contentTintColor = Theme.t3
            card.remove.target = self
            card.remove.action = #selector(removeCard(_:))
            for view in [card.bar, card.passage, card.note, card.remove] { card.box.addSubview(view) }
            addSubview(card.box)
            return card
        }
        refreshFont(width: width)
    }

    /// The cards' words at the text size now; what is being written in a note stays.
    func refreshFont(width: CGFloat) {
        for (card, quote) in zip(cards, quotes) {
            card.passage.attributedStringValue = TextStyles.plain(quote.text.replacingOccurrences(of: "\n", with: " "), font: Theme.meta(),
                                                                  color: Theme.t2, line: Theme.metaLine)
            card.note.font = Theme.ui()
        }
        measure(width: width)
        needsLayout = true
    }

    /// The passages' heights at this width: one line or two.
    func measure(width: CGFloat) {
        let textWidth = max(40, width - 12 - 10 - 32)
        for card in cards {
            let size = card.passage.attributedStringValue.boundingRect(with: CGSize(width: textWidth, height: 1000), options: [.usesLineFragmentOrigin]).size
            card.quoteHeight = min(Theme.metaLine * 2, max(Theme.metaLine, ceil(size.height / Theme.metaLine) * Theme.metaLine))
        }
    }

    /// Puts the caret in the newest note.
    func focusLastNote() {
        guard let last = cards.last else { return }
        window?.makeFirstResponder(last.note)
    }

    override func layout() {
        super.layout()
        var y: CGFloat = 0
        for card in cards {
            let height = Self.cardHeight(card)
            card.box.frame = CGRect(x: 0, y: y, width: bounds.width, height: height)
            card.bar.frame = CGRect(x: 12, y: 8, width: 2, height: card.quoteHeight)
            card.passage.frame = CGRect(x: 12 + 10, y: 8, width: bounds.width - 22 - 32, height: card.quoteHeight)
            card.remove.frame = CGRect(x: bounds.width - 28, y: 6, width: 22, height: 22)
            card.note.frame = CGRect(x: 12, y: 8 + card.quoteHeight + 4, width: bounds.width - 24, height: Self.noteHeight)
            y += height + Self.gap
        }
    }

    @objc private func removeCard(_ sender: NSButton) {
        guard let index = cards.firstIndex(where: { $0.remove === sender }) else { return }
        var next = quotes
        next.remove(at: index)
        show(next, width: bounds.width)
        onChange?(next)
    }

    func controlTextDidChange(_ notification: Notification) {
        guard let field = notification.object as? NSTextField, let index = cards.firstIndex(where: { $0.note === field }) else { return }
        quotes[index].note = field.stringValue
        onChange?(quotes)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
        guard selector == #selector(NSResponder.insertNewline(_:)) else { return false }
        onReturn?()
        return true
    }
}
