import AppKit
import OrZenKit

/// The new words of an arriving answer fade in (`WordFade` says when), drawn as a passing color
/// on the text's layout (a temporary attribute), so only the fading words are drawn again; with
/// “reduce motion” on they show at once.
@MainActor
final class StreamFade: NSObject {
    private let words = WordFade()
    private var link: CADisplayLink?
    /// The text views on screen of these rows.
    var views: ((Set<String>) -> [(id: String, text: TranscriptTextView)])?

    /// Another conversation: nothing of it fades.
    func reset() {
        words.reset()
        stop()
    }

    /// The rows of a build: words that `live` answers gained since the last one fade in.
    func note(_ rows: [TranscriptRow], indexes: [String: Int], texts: [String: MeasuredText], live: Set<String>, initial: Bool, in view: NSView) {
        words.note(rows, indexes: indexes, texts: texts, live: live, initial: initial, still: NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
                   now: CACurrentMediaTime())
        if !words.isEmpty, link == nil {
            let link = view.displayLink(target: self, selector: #selector(frame))
            link.add(to: .main, forMode: .common)
            self.link = link
        }
    }

    /// A row's text as it shows now: its fading words as bright as they have come. Called as soon
    /// as a row's view takes new text, so its first frame already has them faded.
    func paint(_ id: String, _ view: TranscriptTextView, at now: CFTimeInterval = CACurrentMediaTime()) {
        guard let fading = words.words(id, at: now), let layout = view.layoutManager, let storage = view.textStorage else { return }
        var touched = NSRange(location: NSNotFound, length: 0)
        view.effectiveAppearance.performAsCurrentDrawingAppearance {
            for (range, shown) in fading where NSMaxRange(range) <= storage.length {
                if shown >= 1 {
                    layout.removeTemporaryAttribute(.foregroundColor, forCharacterRange: range)
                } else {
                    storage.enumerateAttribute(.foregroundColor, in: range) { value, part, _ in
                        // Resolved for the view's appearance, so the fade multiplies the color's own transparency.
                        let color = NSColor(cgColor: ((value as? NSColor) ?? .textColor).cgColor) ?? .textColor
                        layout.addTemporaryAttribute(.foregroundColor, value: color.withAlphaComponent(color.alphaComponent * shown), forCharacterRange: part)
                    }
                }
                touched = touched.location == NSNotFound ? range : NSUnionRange(touched, range)
            }
        }
        if touched.location != NSNotFound { layout.invalidateDisplay(forCharacterRange: touched) }
    }

    @objc private func frame(_ link: CADisplayLink) {
        let now = link.targetTimestamp
        for (id, text) in views?(words.rows) ?? [] { paint(id, text, at: now) }
        words.prune(at: now)
        if words.isEmpty { stop() }
    }

    private func stop() {
        link?.invalidate()
        link = nil
    }
}
