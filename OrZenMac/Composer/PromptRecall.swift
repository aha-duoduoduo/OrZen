import Foundation

/// ↑ in an empty composer brings back what you sent in this conversation, the newest first; ↓
/// comes forward, and past the newest the field is empty again. Once edited, a recalled prompt is
/// a draft like any other and the arrows move the caret. T3 Code and Claude Code do the same.
struct PromptRecall {
    /// Which prompt is shown, 0 the newest; nil when none is.
    private var index: Int?
    /// What was put in the field, to tell it from a draft.
    private var shown: String?

    /// How many prompts back it has gone.
    var reached: Int { index ?? 0 }

    /// The text for the field, or nil when the key is not for recalling. `atEdge`: the caret is on
    /// the field's first line going up, its last going down.
    mutating func step(up: Bool, prompts: [String], text: String, atEdge: Bool) -> String? {
        if text != shown { reset() }
        guard text.isEmpty || atEdge else { return nil }
        if shown == nil, !up { return nil }
        let next = (index ?? -1) + (up ? 1 : -1)
        if next < 0 {
            reset()
            return ""
        }
        guard next < prompts.count else { return nil }
        index = next
        shown = prompts[next]
        return shown
    }

    mutating func reset() {
        index = nil
        shown = nil
    }
}
