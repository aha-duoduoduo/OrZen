import Foundation
import Testing
@testable import OrZenKit

/// A Claude Code subagent, a step of its conversation, read as a conversation of its own.
struct SubagentTranscriptTests {
    private func item(_ id: String, _ kind: String, parent: String?, at position: Int, status: String = "completed", _ data: JSONValue) -> Item {
        Item(id: id, conversationId: "c1", turnId: "t1", parentId: parent, position: position, kind: kind, status: status, data: data)
    }

    @Test func itsTaskThenWhatItDid() throws {
        let items = [
            item("s1", "subagent", parent: nil, at: 3, status: "running", ["tool": "Agent", "description": "改写测试", "prompt": "改写计费测试"]),
            item("c1", "command", parent: "s1", at: 4, ["command": "go test ./..."]),
            item("a1", "assistant", parent: "s1", at: 5, ["text": "还剩两个失败"]),
            item("other", "assistant", parent: nil, at: 6, ["text": "主对话的回答"])
        ]
        let records = try #require(SubagentTranscript.records(of: "s1", items: Dictionary(uniqueKeysWithValues: items.map { ($0.id, $0) }), turns: [:]))
        #expect(records.items.map(\.id) == ["s1:task", "c1", "a1"])
        #expect(records.items[0].kind == "user" && records.items[0].text == "改写计费测试")
        #expect(records.items.allSatisfy { $0.parentId == nil && $0.turnId == "s1:turn" })
        #expect(records.turns.map(\.status) == ["running"])
    }

    @Test func aReportHandedBackIsItsAnswer() throws {
        let step = item("s1", "subagent", parent: nil, at: 3, ["tool": "Agent", "prompt": "查一下", "output": "查完了"])
        let records = try #require(SubagentTranscript.records(of: "s1", items: ["s1": step], turns: [:]))
        #expect(records.items.map(\.text) == ["查一下", "查完了"])
    }
}
