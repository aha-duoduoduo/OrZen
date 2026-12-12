import Foundation
import Testing
@testable import OrZenKit

/// The words, as `swift test` reads them in English: a package's strings
/// follow the language of the program that runs it, which here has only English.
struct AttentionTests {
    private func conversation(_ status: ConversationStatus, last: String? = nil, continues: String? = nil, parent: String? = nil, preview: String = "", active: String = "2026-10-26T00:00:00Z") -> Conversation {
        Conversation(
            id: "c1", parentId: parent, title: "整理推送服务", kind: "chat", cwd: "", agent: "claude-code", model: nil, effort: nil,
            permissionMode: nil, status: status, lastTurnStatus: last, continues: continues, preview: preview, queueHeld: false, pinnedAt: nil, archivedAt: nil,
            readAt: nil, deletedAt: nil, context: nil, createdAt: "2026-10-26T00:00:00Z", activityAt: active, seq: 1)
    }

    private func request(_ data: JSONValue) -> Item {
        Item(id: "r1", conversationId: "c1", turnId: "t1", position: 3, kind: "request", status: "pending", data: data)
    }

    @Test func whatIsWorthTelling() {
        let running = conversation(.running)
        #expect(Attention.of(old: running, new: conversation(.idle, last: "completed")) == .ended(failed: false))
        #expect(Attention.of(old: running, new: conversation(.idle, last: "failed")) == .ended(failed: true))
        #expect(Attention.of(old: running, new: conversation(.waiting)) == .waiting)
        #expect(Attention.of(old: conversation(.waiting), new: conversation(.idle, last: "completed", active: "2026-10-26T00:01:00Z")) == .ended(failed: false))
        #expect(Attention.of(old: conversation(.waiting, last: "completed"), new: conversation(.idle, last: "completed")) == nil, "没有一轮结束，只是请求撤回了或答过了")
        #expect(Attention.of(old: running, new: conversation(.idle, last: "interrupted")) == nil, "你自己停止的一轮")
        #expect(Attention.of(old: running, new: conversation(.idle, last: "completed", continues: "background")) == nil, "Agent 在等后台的工作")
        #expect(Attention.of(old: conversation(.idle), new: running) == nil)
        #expect(Attention.of(old: conversation(.running, parent: "p1"), new: conversation(.waiting, parent: "p1")) == nil, "子对话的请求会转到上层对话")
    }

    /// What another conversation started tells nothing unless its agent asked for you; a
    /// conversation's own setting narrows what it tells.
    @Test func quietTurnsAndSettings() {
        let running = conversation(.running)
        var quiet = conversation(.idle, last: "completed", preview: "收到")
        quiet.lastTurnQuiet = true
        #expect(Attention.of(old: running, new: quiet) == nil, "别的对话发起的一轮")
        quiet.lastTurnStatus = "failed"
        #expect(Attention.of(old: running, new: quiet) == nil, "成员回发起方的一轮，失败也安静")
        var alerted = conversation(.idle, last: "completed", preview: "设计稿在这里")
        alerted.lastTurnAlert = "两版设计稿都好了，**等你选**一版。"
        #expect(Attention.of(old: running, new: alerted) == .ended(failed: false))
        #expect(Attention.ended(failed: false).notice(conversation: alerted, request: nil, failure: nil, resumes: false)?.body == "两版设计稿都好了，等你选一版。", "只是写给你的话")
        var waitingReply = conversation(.idle, last: "completed", continues: "reply")
        #expect(Attention.of(old: running, new: waitingReply) == .ended(failed: false), "你发起的一轮，在等别的对话回话也通知")
        waitingReply.lastTurnQuiet = true
        #expect(Attention.of(old: running, new: waitingReply) == nil, "别的对话发起的一轮在等回话，照旧安静")
        waitingReply.lastTurnQuiet = false
        waitingReply.continues = nil

        var needsYou = conversation(.idle, last: "completed")
        needsYou.notifications = "needs_you"
        #expect(Attention.of(old: running, new: needsYou) == nil, "只在需要我处理时：完成不通知")
        needsYou.lastTurnStatus = "failed"
        #expect(Attention.of(old: running, new: needsYou) == .ended(failed: true))
        needsYou.lastTurnStatus = "completed"
        needsYou.lastTurnAlert = "等你决定"
        #expect(Attention.of(old: running, new: needsYou) == .ended(failed: false), "Agent 请你看的算需要你")
        var waiting = conversation(.waiting)
        waiting.notifications = "needs_you"
        #expect(Attention.of(old: running, new: waiting) == .waiting)
        waiting.notifications = "off"
        #expect(Attention.of(old: running, new: waiting) == nil, "关掉后请求也不通知")
    }

    @Test func waitingSaysWhatWaits() {
        let waiting = conversation(.waiting)
        let question = request(["request": "question", "questions": [["id": "q1", "question": "选哪种颜色？"]]])
        #expect(Attention.waiting.notice(conversation: waiting, request: question, failure: nil, resumes: false)?.body == "Waiting for your answer\n选哪种颜色？")
        let passedUp = request(["request": "permission", "tool": "Write", "forwardedFrom": ["title": "写测试的子代理"]])
        #expect(Attention.waiting.notice(conversation: waiting, request: passedUp, failure: nil, resumes: false)?.body == "Subagent “写测试的子代理” needs your approval\nWrite")
        #expect(Attention.waiting.notice(conversation: waiting, request: request(["request": "plan"]), failure: nil, resumes: false)?.body == "Plan waiting for approval")
        #expect(Attention.waiting.notice(conversation: waiting, request: nil, failure: nil, resumes: false)?.body == "Waiting for you")
    }

    @Test func endedSaysHowItEnded() {
        let done = conversation(.idle, last: "completed", preview: "## 结果\n已经完成**推送服务**")
        #expect(Attention.ended(failed: false).notice(conversation: done, request: nil, failure: nil, resumes: false) == AttentionNotice(title: "整理推送服务", body: "结果 已经完成推送服务"))
        let failed = conversation(.idle, last: "failed")
        let notice = { (failure: Failure?, resumes: Bool) in Attention.ended(failed: true).notice(conversation: failed, request: nil, failure: failure, resumes: resumes)?.body }
        #expect(notice(Failure(class: "provider", message: "模型服务返回 500"), false) == "Failed\n模型服务返回 500")
        #expect(notice(Failure(class: "usage_limit", message: ""), true) == "Usage limit reached; continues automatically when it resets")
        #expect(notice(Failure(class: "usage_limit", message: ""), false) == "Usage limit reached", "没有排上续跑")
        #expect(notice(Failure(class: "host_restart", message: "Host 已重启"), false) == nil, "重启打断的一轮会自己继续")
    }

    /// The same texts as the push service's own test.
    @Test func whatAnAgentWroteHasNoMarks() {
        #expect(AttentionText.plain("""
            ## 样例改好了

            > 引用的*一句*话，~~旧的~~


            - **列宽**：见 [说明](https://example.com/a_(b)_c)
              * 运行 `npm run a_b*c*`
            1. ***第一步***

            ![截图](/tmp/a b.png)

            | 名称 | 状态 |
            |---|:-:|
            | 表格 | **好了** |

            ---
            ```sh
            # 注释
            ls **/*.ts
            ```
            完。
            """) == "样例改好了\n引用的*一句*话，旧的\n列宽：见 说明\n运行 npm run a_b*c*\n1. 第一步\n名称 · 状态\n表格 · 好了\n# 注释\nls **/*.ts\n完。")
        for text in ["2**3 和 4**5，长*宽*高，3 * 4 * 5", "src/**/*.ts、test/**/*.ts、*.js、*.md", "__init__.py、snake_case_name、_id、_name", "#12 和 a || b", "看 https://example.com/x_y_z_"] {
            #expect(AttentionText.plain(text) == text)
        }
        let body = { (preview: String) in
            Attention.ended(failed: false).notice(conversation: conversation(.idle, last: "completed", preview: preview), request: nil, failure: nil, resumes: false)?.body
        }
        // An answer the Host cut inside a mark loses what is left of it.
        for (end, shown) in [("，**重要", "，重要"), ("，**重要*", "，重要"), ("，[说明](https://exa", "，说明"), ("，![图](/tmp/a", "，"), ("，`npm te", "，npm te"), ("，2**10", "，2**10"), ("，长*宽*高、*.ts、__init__.py", "，长*宽*高、*.ts、__init__.py")] {
            let start = String(repeating: "字", count: 200 - end.utf16.count)
            #expect(body(start + end) == start + shown)
        }
        #expect(body("![图](/tmp/a.png)") == "Done")
        #expect(body("一\n\n- 二\n- **三**\n四") == "一 二 三", "前三行接成一行")
        let question = request(["request": "question", "questions": [["id": "q1", "question": "用 **A** 还是 `B`？"]]])
        #expect(Attention.waiting.notice(conversation: conversation(.waiting), request: question, failure: nil, resumes: false)?.body == "Waiting for your answer\n用 A 还是 B？")
        let command = request(["request": "permission", "title": "ls `pwd`/**/*.ts"])
        #expect(Attention.waiting.notice(conversation: conversation(.waiting), request: command, failure: nil, resumes: false)?.body == "Needs your approval\nls `pwd`/**/*.ts", "命令原样")
    }

    /// A notification the push service sends a phone opens the same way as one posted here.
    @Test func routeReadsEitherKind() throws {
        let route = NotificationRoute(hostId: "h1", conversationId: "c1", kind: "request.opened", requestId: "r1")
        #expect(NotificationRoute(userInfo: route.userInfo) == route)
        let pushed: [AnyHashable: Any] = ["aps": ["alert": ["title": "整理推送服务"]], "hostId": "h1", "conversationId": "c1", "kind": "turn.ended"]
        #expect(NotificationRoute(userInfo: pushed) == NotificationRoute(hostId: "h1", conversationId: "c1", kind: "turn.ended"))
        #expect(NotificationRoute(userInfo: ["aps": [:]]) == nil)
    }
}
