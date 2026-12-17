import AppKit
import OrZenKit

extension TranscriptController {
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
