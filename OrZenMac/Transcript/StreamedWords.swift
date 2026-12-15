import AppKit
import OrZenKit

/// An arriving answer on the Mac: its words drawn as they come in (`StreamFade`), and the foot
/// followed as it goes with them.
extension TranscriptController {
    /// Draws these rows' words as they show now, those on screen.
    func drawWords(of ids: Set<String>, at now: CFTimeInterval) {
        let visible = table.rows(in: table.visibleRect)
        for index in visible.location..<NSMaxRange(visible) where index > 0 && index <= rows.count && ids.contains(rows[index - 1].id) {
            guard let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) as? TextCell else { continue }
            cell.textView.show(arriving: wordFade.shown(rows[index - 1].id, at: now))
        }
    }

    override func footMoved() {
        guard pinned, !rows.isEmpty else { return }
        updateSpacer(easing: true)
        glideToBottom(from: clip.bounds.origin.y)
    }
}
