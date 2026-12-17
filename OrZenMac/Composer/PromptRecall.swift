import Foundation

struct PromptRecall {
    private var index: Int?
    private var shown: String?

    var reached: Int { index ?? 0 }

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
