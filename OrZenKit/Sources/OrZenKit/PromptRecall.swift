import Foundation

/// ↑ in the composer brings back what was sent in this conversation, the newest first; ↓ comes
/// forward, and past the newest what was being written is back. A prompt changed after it came
/// back keeps the change while the arrows go past it, until something is sent.
public struct PromptRecall {
    /// The prompt in the field, counted from the newest; nil while the field holds the draft.
    private var index: Int?
    /// What the field was given for that prompt, to tell a change from it.
    private var shown = ""
    /// What was written and not sent when ↑ went back from it.
    private var draft = ""
    private var edits: [Int: String] = [:]

    public init() {}

    public var reached: Int { index ?? 0 }

    /// Whether ↓ has somewhere to go: the field holds a prompt brought back, changed or not.
    public var goesForward: Bool { index != nil }

    /// Whether the field holds a prompt as it came back: a command in it is not being typed.
    public func shows(_ text: String) -> Bool { index != nil && text == shown }

    /// The text for the field, or nil when the key only moves the caret. `atEdge`: the caret is on
    /// the field's first line going up, its last going down.
    public mutating func step(up: Bool, prompts: [String], text: String, atEdge: Bool) -> String? {
        guard text.isEmpty || atEdge else { return nil }
        guard let index else {
            guard up, !prompts.isEmpty else { return nil }
            draft = text
            return show(0, of: prompts)
        }
        if text != shown { edits[index] = text.isEmpty ? nil : text }
        let next = index + (up ? 1 : -1)
        if next < 0 {
            self.index = nil
            return draft
        }
        guard next < prompts.count else { return nil }
        return show(next, of: prompts)
    }

    private mutating func show(_ next: Int, of prompts: [String]) -> String {
        index = next
        shown = edits[next] ?? prompts[next]
        return shown
    }

    /// The draft, for the field once the prompt in its place was sent; nil when the field held it.
    public mutating func takeDraft() -> String? {
        defer { reset() }
        return index == nil ? nil : draft
    }

    /// What to keep as the conversation's draft while the field holds `text`.
    public func kept(_ text: String) -> String {
        guard index != nil, !text.isEmpty, text != shown else { return index == nil ? text : draft }
        return draft.isEmpty ? text : draft + "\n\n" + text
    }

    public mutating func reset() { self = PromptRecall() }
}

/// The recall of each conversation left while it showed a prompt, so that back in it ↓ still goes
/// down to the draft. Only in memory: on disk the draft is `PromptRecall.kept`.
public struct PromptRecalls {
    private var left: [String: (recall: PromptRecall, text: String)] = [:]

    public init() {}

    public mutating func leave(_ key: String, _ recall: PromptRecall, showing text: String) {
        left[key] = recall.goesForward ? (recall, text) : nil
    }

    /// The recall and the field's words, while the conversation's draft is still what it was left with.
    public mutating func resume(_ key: String, draft: String) -> (recall: PromptRecall, text: String)? {
        guard let kept = left.removeValue(forKey: key), kept.recall.kept(kept.text) == draft else { return nil }
        return kept
    }
}
