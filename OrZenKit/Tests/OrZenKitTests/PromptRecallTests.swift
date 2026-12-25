import Testing
@testable import OrZenKit

/// ↑ over something written and not sent used to put the old prompt in its place for good; then,
/// with a recalled prompt changed by a letter, ↓ no longer went down to the draft (2026-12-25).
struct PromptRecallTests {
    private let sent = ["two", "one"]

    @Test func draftComesBack() {
        var recall = PromptRecall()
        #expect(recall.step(up: true, prompts: sent, text: "draft", atEdge: true) == "two")
        #expect(recall.kept("two") == "draft")
        #expect(recall.step(up: true, prompts: sent, text: "two", atEdge: true) == "one")
        #expect(recall.step(up: true, prompts: sent, text: "one", atEdge: true) == nil)
        #expect(recall.step(up: false, prompts: sent, text: "one", atEdge: true) == "two")
        #expect(recall.step(up: false, prompts: sent, text: "two", atEdge: true) == "draft")
        #expect(recall.kept("draft") == "draft")
        #expect(recall.step(up: false, prompts: sent, text: "draft", atEdge: true) == nil)
    }

    @Test func editedPromptStillGoesDownToDraft() {
        var recall = PromptRecall()
        _ = recall.step(up: true, prompts: sent, text: "draft", atEdge: true)
        #expect(recall.kept("two, edited") == "draft\n\ntwo, edited")
        #expect(recall.step(up: true, prompts: sent, text: "two, edited", atEdge: true) == "one")
        #expect(recall.step(up: false, prompts: sent, text: "one", atEdge: true) == "two, edited")
        #expect(recall.step(up: false, prompts: sent, text: "two, edited", atEdge: true) == "draft")
        #expect(recall.step(up: true, prompts: sent, text: "draft", atEdge: true) == "two, edited")
        #expect(recall.takeDraft() == "draft")
        #expect(recall.takeDraft() == nil)
    }

    @Test func leftAndBackStillGoesDownToDraft() {
        var recall = PromptRecall()
        _ = recall.step(up: true, prompts: sent, text: "draft", atEdge: true)
        var left = PromptRecalls()
        left.leave("a", recall, showing: "two, edited")
        #expect(left.resume("a", draft: "written elsewhere meanwhile") == nil)
        left.leave("a", recall, showing: "two, edited")
        guard var back = left.resume("a", draft: recall.kept("two, edited")) else { Issue.record("not resumed"); return }
        #expect(back.text == "two, edited")
        #expect(back.recall.step(up: false, prompts: sent, text: back.text, atEdge: true) == "draft")
    }

    @Test func caretWithinLinesStays() {
        var recall = PromptRecall()
        #expect(recall.step(up: true, prompts: sent, text: "a\nb", atEdge: false) == nil)
        #expect(recall.kept("a\nb") == "a\nb")
        #expect(recall.step(up: true, prompts: sent, text: "", atEdge: true) == "two")
        #expect(recall.step(up: false, prompts: sent, text: "two", atEdge: true) == "")
    }
}
