import Foundation
import Testing
@testable import OrZenKit

struct ConversationListTests {
    private let full = Conversation(
        id: "c1", parentId: "p1", title: "播放器：Bug 修复", titleSource: "generated", kind: "project", cwd: "/Users/me/Documents/播放器/.claude/worktrees/修复", project: "/Users/me/Documents/播放器", agent: "codex",
        model: "gpt-6", effort: "high", fast: true, permissionMode: "ask", compactAt: 250_000, status: .waiting, lastTurnStatus: "failed", continues: "background", lastTurnQuiet: true, lastTurnAlert: "等你选", notifications: "needs_you", preview: "改好了：**两处**", queueHeld: true, pinnedAt: "2026-10-01T00:00:00Z",
        archivedAt: "2026-10-02T00:00:00Z", readAt: "2026-10-03T00:00:00Z", deletedAt: "2026-10-04T00:00:00Z",
        forkedFrom: ForkOrigin(conversationId: "c0", turnId: "t9"), origin: Origin(kind: "agent", name: "aside", role: "巡检"),
        context: ContextUsage(usedTokens: 1200, maxTokens: 200_000),
        agentStatus: ["jb": "⚡ jb · default", "mcp": "rea"], ext: ConversationExt(relay: RelayStanding(role: "巡检", duty: "看日志、报异常", coordinator: true)), createdAt: "2026-09-01T00:00:00Z",
        activityAt: "2026-10-05T00:00:00Z", seq: 42)
    private let bare = Conversation(
        id: "c2", parentId: nil, title: "", kind: "chat", cwd: "", agent: "claude-code", model: nil, effort: nil,
        permissionMode: nil, status: .idle, queueHeld: false, pinnedAt: nil, archivedAt: nil, readAt: nil, deletedAt: nil,
        context: nil, createdAt: "2026-09-01T00:00:00Z", activityAt: "2026-09-01T00:00:00Z", seq: 7)

    @Test func roundTrip() throws {
        let decoded = try #require(ConversationList.decode(ConversationList.encode(seq: 99, [full, bare])))
        #expect(decoded.seq == 99)
        #expect(decoded.conversations == [full, bare])
    }

    /// A field added to `Conversation` has to be in the cache's list too (`Conversation.fields`),
    /// or it is lost between launches until the Host sends that conversation again: `full` sets
    /// every field, to the fields of what it holds, to something other than nothing, so
    /// `roundTrip` finds one the cache drops.
    @Test func writesEveryField() {
        func empty(_ value: Any, at path: String) {
            let mirror = Mirror(reflecting: value)
            switch value {
            case let text as String: #expect(!text.isEmpty, "full sets \(path)")
            case let flag as Bool: #expect(flag, "full sets \(path)")
            case let list as any Collection: #expect(!list.isEmpty, "full sets \(path)")
            default:
                if mirror.displayStyle == .optional {
                    guard let some = mirror.children.first else { Issue.record("full sets \(path)"); return }
                    empty(some.value, at: path)
                } else if mirror.displayStyle == .struct {
                    for child in mirror.children { empty(child.value, at: path + "." + (child.label ?? "?")) }
                }
            }
        }
        empty(full, at: "conversation")
    }

    /// One in a worktree is listed under its repository's project; one without is under its own folder.
    @Test func projectPath() {
        #expect(full.projectPath == "/Users/me/Documents/播放器")
        #expect(bare.projectPath == bare.cwd)
    }

    @Test func cutShortReadsAsNothing() {
        let data = ConversationList.encode(seq: 1, [full, bare])
        #expect(ConversationList.decode(data.dropLast(3)) == nil)
        #expect(ConversationList.decode(Data("{\"seq\":1}".utf8)) == nil)
    }
}
