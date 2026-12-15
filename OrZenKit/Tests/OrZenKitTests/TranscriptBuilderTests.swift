import Foundation
import Testing
@testable import OrZenKit

/// `swift test` reads the rows' words in English: a package's strings follow the language of the
/// program that runs it, which here has only English.
struct TranscriptBuilderTests {
    func builder(toggled: Set<String> = [], opened: Set<String> = []) -> TranscriptBuilder {
        TranscriptBuilder(cwd: "/work/app", agentName: { $0 == "claude-code" ? "Claude Code" : $0 },
                          modelName: { model, _ in model }, toggled: toggled, openedSteps: opened,
                          markdown: { MarkdownBlocks.parse($0.text) })
    }

    func item(_ id: String, _ kind: String, turn: String = "t1", position: Int, status: String = "completed", _ data: JSONValue) -> Item {
        Item(id: id, conversationId: "c1", turnId: turn, position: position, kind: kind, status: status, data: data)
    }

    /// The rows of these items as one turn, `t1`, by Claude Code; an answer's actions left out,
    /// `actionsRow` has them.
    func laidOut(_ items: [Item], _ status: String = "completed", toggled: Set<String> = [], opened: Set<String> = []) throws -> [TranscriptRow] {
        try allRows(items, status, toggled: toggled, opened: opened).filter { if case .actions = $0.content { false } else { true } }
    }

    func allRows(_ items: [Item], _ status: String = "completed", toggled: Set<String> = [], opened: Set<String> = [],
                 configure: (inout TranscriptBuilder) -> Void = { _ in }) throws -> [TranscriptRow] {
        var builder = builder(toggled: toggled, opened: opened)
        configure(&builder)
        return builder.rows(items: items, turns: ["t1": try turn(status)], defaultAgent: "claude-code")
    }

    /// A text to put into Chinese goes in paragraphs: code and Chinese kept, the rest a few to a
    /// request, joined back in order.
    @Test func translationGoesInParagraphs() {
        let text = "First paragraph here.\n\n```swift\nlet a = 1\n\nlet b = 2\n```\n\n已经是中文的一段。\n\nSecond one, longer.\nStill the second.\n\nThird.\n\nFourth part.\n\nFifth part."
        let chunks = TranslationChunks.split(text)
        #expect(chunks.map(\.translates) == [true, false, false, true, true, true, true])
        #expect(chunks[1].text == "```swift\nlet a = 1\n\nlet b = 2\n```")
        #expect(TranslationChunks.batches(chunks) == [[0, 3], [4, 5], [6]])
        #expect(TranslationChunks.join(chunks, [0: "第一段。"]).hasPrefix("第一段。\n\n```swift"))
    }

    /// A finished answer has its actions under it and what it changed: English can be put into
    /// Chinese, and shown so its blocks keep their ids; a running turn has none.
    /// A branched conversation marks where it left the one it came from: under the last turn it
    /// copied, before what was said after.
    @Test func branchMarksWhereItLeft() throws {
        var copied = try turn("completed")
        copied.copiedFrom = ForkOrigin(conversationId: "c0", turnId: "t9")
        var next = Turn(id: "t2", conversationId: "c1", position: 1, status: "completed", agent: "claude-code", createdAt: "2026-01-01T00:01:00.000Z")
        next.durationMs = 1000
        var built = builder()
        built.forkedFrom = ForkOrigin(conversationId: "c0", turnId: "t9")
        let items = [item("u1", "user", position: 0, ["text": "先这样"]), item("a1", "assistant", position: 1, ["text": "好"]),
                     item("u2", "user", turn: "t2", position: 2, ["text": "再换个做法"]), item("a2", "assistant", turn: "t2", position: 3, ["text": "换了"])]
        let rows = built.rows(items: items, turns: ["t1": copied, "t2": next], defaultAgent: "claude-code").map(\.id)
        let mark = try #require(rows.firstIndex(of: "fork:c0"))
        #expect(mark > (rows.firstIndex(of: "a1#0") ?? .max) && mark < (rows.firstIndex(of: "u2") ?? -1))
    }

    @Test func answerHasItsActions() throws {
        let english = [item("u1", "user", position: 0, ["text": "看看"]),
                       item("a1", "assistant", position: 1, ["text": "The home screen now matches the mockup and both platforms build."])]
        let rows = try allRows(english)
        guard case .actions(let actions) = rows.last?.content else { Issue.record("no actions"); return }
        #expect(actions.itemId == "a1" && actions.turnId == "t1" && actions.translatable && !actions.translated && actions.last)
        let shown = try allRows(english) { builder in
            builder.translations = ["a1": "首页已经和效果图一致，两个平台都编译通过。"]
            builder.showingTranslation = ["a1"]
        }
        guard case .block(.paragraph(let runs)) = shown.first(where: { $0.id == "a1#0" })?.content else { Issue.record("no block"); return }
        #expect(runs.map(\.text).joined().hasPrefix("首页"))
        guard case .actions(let translated) = shown.last?.content else { Issue.record("no actions"); return }
        #expect(translated.translated)
        let chinese = [english[0], item("a1", "assistant", position: 1, ["text": "首页已经和效果图一致，两个平台都编译通过。"])]
        guard case .actions(let plain) = try allRows(chinese).last?.content else { Issue.record("no actions"); return }
        #expect(!plain.translatable)
        #expect(!(try allRows(english, "running")).contains { if case .actions = $0.content { true } else { false } })
    }

    func turn(_ status: String) throws -> Turn {
        try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"t1","conversationId":"c1","position":0,"status":"\#(status)","agent":"claude-code","model":"opus","durationMs":34000,"createdAt":"2026-01-01T00:00:00.000Z"}"#.utf8))
    }

    var exchange: [Item] {
        [
            item("u1", "user", position: 0, ["text": "加上校验"]),
            item("s1", "search", position: 1, ["tool": "Read", "path": "/work/app/src/form.ts"]),
            item("c1", "command", position: 2, ["tool": "Bash", "command": "npm test", "exitCode": 0]),
            item("f1", "file_change", position: 3, ["tool": "Edit", "changes": [["path": "/work/app/src/form.ts", "kind": "update"]],
                                                     "input": ["old_string": "a", "new_string": "a\nb"]]),
            item("a1", "assistant", position: 4, ["text": "加好了：\n\n- 范围\n- 必填"])
        ]
    }

    @Test func finishedTurnFoldsItsSteps() throws {
        let rows = try laidOut(exchange)
        #expect(rows.map(\.id) == ["u1", "header:t1", "a1#0", "a1#1", "summary:t1:files"])
        #expect(rows.map(\.gap) == [.none, .turn, .afterHeader, .afterHeader, .item])
        guard case .header(let header) = rows[1].content else { Issue.record("no header"); return }
        #expect(header.agent == "Claude Code")
        #expect(header.phase == .done(durationMs: 34000))
        #expect(header.steps == 3 && !header.expanded)
    }

    /// A thought on one line opens only where the line cuts it short, to its whole text; one of
    /// several lines always opens.
    @Test func thoughtOpensToItsText() throws {
        let items = [
            item("u1", "user", position: 0, ["text": "加上校验"]),
            item("r1", "reasoning", position: 1, ["text": "先看看表单的校验写在哪里，再决定加在哪一层"]),
            item("r2", "reasoning", position: 2, ["text": "找到了。\n\n校验在提交时做"]),
            item("a1", "assistant", position: 3, ["text": "加好了"])
        ]
        let rows = try laidOut(items, toggled: ["t1"], opened: ["steps:r1"])
        let steps = rows.compactMap { row -> (String, Step)? in if case .step(let step) = row.content { (row.id, step) } else { nil } }
        let one = try #require(steps.first { $0.0 == "r1" }?.1)
        let two = try #require(steps.first { $0.0 == "r2" }?.1)
        // Its line holds its first sentence: a thought of one sentence opens only when the line
        // cuts it short; a longer one, always.
        #expect(one.icon == .think && one.what == "先看看表单的校验写在哪里，再决定加在哪一层" && one.opens && one.opensWhenCut)
        #expect(two.icon == .think && two.what == "找到了。" && two.opens && !two.opensWhenCut)
    }

    /// A command answers with a note, not a reply: it stays in sight, in full, rather than folded
    /// away as a step; a note in the middle of the work is still a step.
    @Test func commandOutputIsItsAnswer() throws {
        let command = [
            item("u1", "user", position: 0, ["text": "/mcp"]),
            item("n1", "notice", position: 1, ["text": "rea: connected, 229 tools (codemode)", "level": "info"])
        ]
        let rows = try laidOut(command)
        #expect(rows.map(\.id) == ["u1", "n1#0"])
        let worked = exchange.dropLast() + [item("n1", "notice", position: 4, ["text": "已重新加载"])]
        let folded = try laidOut(Array(worked))
        #expect(folded.map(\.id) == ["u1", "header:t1", "n1#0", "summary:t1:files"])
        let opened = try laidOut(Array(worked), toggled: ["t1"])
        #expect(opened.filter { $0.id == "n1#0" }.count == 1, "展开后它仍在原来的位置，只出现一次")
        let reply = try laidOut(exchange + [item("n2", "notice", position: 5, ["text": "压缩了上下文"])])
        #expect(!reply.contains { $0.id.hasPrefix("n2") }, "有回答时，提示仍是步骤")
    }

    /// A message from another conversation is a line saying where it came from, which opens to
    /// the message; a message sent to one stays in sight under the answer, folded or not, and opens
    /// it, until its answer comes back as a message of its own.
    @Test func messagesBetweenConversationsOpenTheOtherOne() throws {
        var built = builder()
        built.senders = ["other": "B · 接口"]
        let sentTo = { (id: String, position: Int, status: String, awaiting: Bool) -> Item in
            var data: [String: JSONValue] = ["display": ["title": "已发给", "text": "C · 文档", "status": "running", "conversation": "third"]]
            if awaiting { data["awaiting"] = true }
            return self.item(id, "x.relay.sent", position: position, status: status, .object(data))
        }
        let items = [
            item("u1", "user", position: 0, ["text": "请配合", "from": ["kind": "agent", "conversationId": "other"]]),
            item("c1", "command", position: 1, ["command": "ls"]),
            sentTo("s1", 2, "running", true),
            sentTo("s2", 3, "completed", true),
            sentTo("s3", 4, "completed", false),
            item("a1", "assistant", position: 5, ["text": "好"])
        ]
        let rows = built.rows(items: items, turns: ["t1": try turn("completed")], defaultAgent: "claude-code")
        #expect(rows.map(\.id) == ["from:u1", "header:t1", "a1#0", "s1", "s3", "actions:t1"], "收起时只有来源一行；回答已回来的不再另起一行")
        guard case .step(let from) = rows[0].content, case .step(let sent) = rows[3].content else { return #expect(Bool(false)) }
        #expect(from.link == "other" && from.what == "B · 接口")
        #expect(from.opens && !from.opened && from.key == "u1")
        #expect(rows[1].gap == .turn, "收起时，下一行与它的距离和与消息的一样")
        #expect(sent.link == "third" && sent.glyph == .running && sent.what == "C · 文档")
        var opened = built
        opened.openedSteps = ["u1"]
        let open = opened.rows(items: items, turns: ["t1": try turn("completed")], defaultAgent: "claude-code")
        #expect(Array(open.map(\.id).prefix(2)) == ["from:u1", "u1"])
        guard case .user(let message) = open[1].content else { return #expect(Bool(false)) }
        #expect(message.relayed, "不是用户打的字：放在左边")
        #expect(open[1].gap == .step, "来自哪里的一行紧贴消息")
        // Renamed since: the line says what it is called now.
        built.names = ["third": "C · 说明书"]
        let renamed = built.rows(items: items, turns: ["t1": try turn("completed")], defaultAgent: "claude-code")
        guard case .step(let now) = renamed[3].content else { return #expect(Bool(false)) }
        #expect(now.what == "C · 说明书")
        let unknown = try laidOut(items)
        guard case .step(let other) = unknown[0].content else { return #expect(Bool(false)) }
        #expect(other.what == "another conversation" && other.link == "other", "不认识的对话也说是别的对话发来的")
    }

    /// The coordinator changed what the conversation runs on: a line in the look of a message's
    /// source, after the turn it came during, which it does not split; it names the coordinator,
    /// a quiet way off it, and opens nothing.
    @Test func aCoordinatorsChangeReadsAfterItsTurn() throws {
        let change = Item(id: "x1", conversationId: "c1", turnId: nil, position: 2, kind: "x.relay.settings", status: "completed",
                          data: ["by": "lead", "byTitle": "总管", "text": "把模型从 Opus 改成 Sonnet",
                                 "display": ["title": "协调者改了设置", "text": "把模型从 Opus 改成 Sonnet", "conversation": "lead"]])
        let items = [
            item("u1", "user", position: 0, ["text": "做网页"]),
            item("c1", "command", position: 1, ["command": "ls"]),
            change,
            item("c2", "command", position: 3, status: "running", ["command": "git status"])
        ]
        let running = try laidOut(items, "running")
        #expect(running.filter { $0.id == "header:t1" }.count == 1, "运行中的一轮不被它分开")
        #expect(running.last?.id == "settings:x1")
        guard case .step(let line) = running.last?.content else { return #expect(Bool(false)) }
        #expect(line.what == "Coordinator 总管 把模型从 Opus 改成 Sonnet" && line.link == "lead" && line.opensWhenCut && line.key == "settings:x1")
        #expect(running.last?.isSource == true && running.last?.gap == .exchange)

        var done = items
        done[3] = item("c2", "command", position: 3, ["command": "git status"])
        done.append(item("a1", "assistant", position: 4, ["text": "好了"]))
        let rows = try allRows(done) { $0.names = ["lead": "OrZen · OrZen 协调"] }
        #expect(rows.map(\.id) == ["u1", "header:t1", "a1#0", "actions:t1", "settings:x1"])
        guard case .step(let named) = rows.last?.content else { return #expect(Bool(false)) }
        #expect(named.what == "OrZen 协调 把模型从 Opus 改成 Sonnet", "名字已经说明是协调者")
        // Cut short, it opens to the whole of it.
        let opened = try allRows(done, opened: ["settings:x1"])
        #expect(opened.suffix(2).map(\.id) == ["settings:x1", "settings:x1#detail"] && opened.last?.isSource == false)
        guard case .detail(let whole) = opened.last?.content else { return #expect(Bool(false)) }
        #expect(whole.text == "Coordinator 总管 把模型从 Opus 改成 Sonnet" && whole.full && whole.underSource)
    }

    /// In a coordinator, a turn another conversation started is the line its message came by:
    /// opened, the message, the work and the answer, which says whom it went back to; what the
    /// coordinator told the user stays in sight under the line. Elsewhere it reads as before.
    @Test func aCoordinatorsExchangesFoldIntoTheirLine() throws {
        func exchangeTurn(alert: String?) throws -> Turn {
            var turn = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"t1","conversationId":"c1","position":0,"status":"completed","agent":"claude-code","model":"opus","durationMs":34000,"createdAt":"2026-01-01T00:00:00.000Z","ext":{"relay":{"kind":"message","from":"role"}}}"#.utf8))
            turn.alert = alert
            return turn
        }
        let items = [
            item("u1", "user", position: 0, ["text": "界面改好了", "from": ["kind": "agent", "conversationId": "role"]]),
            item("c1", "command", position: 1, ["command": "ls"]),
            item("a1", "assistant", position: 2, ["text": "收到，合并吧"])
        ]
        var built = builder()
        built.senders = ["role": "IFN · 用户体验"]
        built.foldsExchanges = true
        let folded = built.rows(items: items, turns: ["t1": try exchangeTurn(alert: nil)], defaultAgent: "claude-code")
        #expect(folded.map(\.id) == ["from:u1"], "收起时只有来源一行")
        let told = built.rows(items: items, turns: ["t1": try exchangeTurn(alert: "用户体验的改动已合并，等你装")], defaultAgent: "claude-code")
        #expect(told.map(\.id) == ["from:u1", "alert:t1#0"], "写给用户的话留在外面")
        var opened = built
        opened.openedSteps = ["u1"]
        let open = opened.rows(items: items, turns: ["t1": try exchangeTurn(alert: nil)], defaultAgent: "claude-code")
        #expect(open.map(\.id).filter { !$0.hasPrefix("actions") } == ["from:u1", "u1", "header:t1", "reply:t1", "a1#0"])
        guard case .notice(let reply) = open.first(where: { $0.id == "reply:t1" })?.content else { return #expect(Bool(false)) }
        #expect(reply.text == "Reply" && reply.detail == "IFN · 用户体验")
        built.foldsExchanges = false
        let role = built.rows(items: items, turns: ["t1": try exchangeTurn(alert: nil)], defaultAgent: "claude-code")
        #expect(role.map(\.id).filter { !$0.hasPrefix("actions") } == ["from:u1", "header:t1", "a1#0"], "不是协调对话：照旧")
    }

    /// 2026-12-13: a coordinator's answer to an answer, which goes to no one, said “回复 …” all the
    /// same. It says whom the Host says it answered, or that the message was read; of a turn from
    /// before the Host kept that, only what is certain.
    @Test func anAnswerSaysOnlyWhomItWentTo() throws {
        let role: JSONValue = ["kind": "agent", "conversationId": "role"], other: JSONValue = ["kind": "agent", "conversationId": "other", "machine": "m2"]
        func line(_ fields: String, status: String = "completed", joined: JSONValue? = nil, tool: String? = nil, says: Bool = true) throws -> String? {
            let turn = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"t1","conversationId":"c1","position":0,"status":"\#(status)","agent":"pi","createdAt":"2026-01-01T00:00:00.000Z",\#(fields)}"#.utf8))
            var items = [item("u1", "user", position: 0, ["text": "甲", "from": role])]
            if let joined { items.append(item("u2", "user", position: 1, ["text": "乙", "from": joined])) }
            if let tool { items.append(item("c1", "tool", position: 2, ["tool": .string(tool)])) }
            if says { items.append(item("a1", "assistant", position: 3, ["text": "丙"])) }
            var built = builder()
            built.senders = ["role": "IFN · 用户体验", "other": "VPS · IFN · 发布"]
            built.foldsExchanges = true
            built.openedSteps = ["u1"]
            for row in built.rows(items: items, turns: ["t1": turn], defaultAgent: "pi") where row.id == "reply:t1" {
                if case .notice(let notice) = row.content { return "\(notice.text) \(notice.detail ?? "")" }
            }
            return nil
        }
        let message = #""ext":{"relay":{"kind":"message"}}"#, answer = #""ext":{"relay":{"kind":"reply"}}"#, none = #","answeredTo":[]"#
        #expect(try line(message + #","answeredTo":[{"conversationId":"role"}]"#) == "Reply IFN · 用户体验")
        #expect(try line(message + #","noAnswer":1"# + none) == "Read IFN · 用户体验")
        #expect(try line(message + #","noAnswer":1"# + none, tool: "nothing_new", says: false) == "Read IFN · 用户体验", "什么都没写就结束，也说已读")
        #expect(try line(answer + none) == "Read IFN · 用户体验", "回答的回答不送给谁")
        #expect(try line(answer + none, joined: other) == "Read IFN · 用户体验, VPS · IFN · 发布")
        #expect(try line(answer + #","answeredTo":[{"conversationId":"other","machine":"m2"}]"#, joined: other) == "Reply VPS · IFN · 发布", "送给后来加入的那个")
        for status in ["running", "failed", "interrupted"] { #expect(try line(answer, status: status) == nil) }
        // Turns from before the Host kept it.
        #expect(try line(message) == "Reply IFN · 用户体验")
        #expect(try line(message + #","noAnswer":1"#) == "Read IFN · 用户体验")
        #expect(try line(message + #","noAnswer":1"#, tool: "mcp__orzen__conversation_reply") == "Reply IFN · 用户体验", "当场回答过")
        #expect(try line(answer) == "Read IFN · 用户体验")
        #expect(try line(answer, joined: role) == nil, "判断不出来")
        #expect(try line(message, joined: other) == nil)
    }

    /// A queued message you did not type waits at the foot as the line saying where it came from,
    /// on the Mac too, opening to it; yours only where the queue is shown in the transcript.
    @Test func aQueuedMessageFromElsewhereIsItsLine() throws {
        func queued(_ id: String, position: Int, from: String) throws -> Turn {
            try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"\#(id)","conversationId":"c1","position":\#(position),"status":"queued","createdAt":"2026-01-01T00:00:00.000Z","input":{"text":"甲乙","attachments":[]},"from":\#(from)}"#.utf8))
        }
        let items = [item("u1", "user", position: 0, ["text": "丙"])]
        let turns = ["t1": try turn("running"), "t2": try queued("t2", position: 1, from: #"{"kind":"extension","name":"ucu"}"#),
                     "t3": try queued("t3", position: 2, from: #"{"kind":"user","clientId":"x"}"#)]
        var built = builder()
        let mac = built.rows(items: items, turns: turns, defaultAgent: "claude-code").map(\.id)
        #expect(mac.suffix(1) == ["from:queued:t2"])
        built.showsQueued = true
        let phone = built.rows(items: items, turns: turns, defaultAgent: "claude-code")
        #expect(phone.suffix(2).map(\.id) == ["from:queued:t2", "queued:t3"])
        guard case .step(let line) = phone[phone.count - 2].content, case .user(let mine) = phone[phone.count - 1].content else { return #expect(Bool(false)) }
        #expect(line.what == "ucu" && line.opens && phone[phone.count - 2].faded && !mine.relayed && mine.queued)
        built.openedSteps = ["queued:t2"]
        let open = built.rows(items: items, turns: turns, defaultAgent: "claude-code")
        guard case .user(let theirs) = open[open.count - 2].content else { return #expect(Bool(false)) }
        #expect(open.suffix(3).map(\.id) == ["from:queued:t2", "queued:t2", "queued:t3"] && theirs.relayed && theirs.text == "甲乙")
        // Sent to the conversation at rest, queued only for the moment before it starts: not drawn.
        let rest = built.rows(items: items, turns: turns.merging(["t1": try turn("completed")]) { $1 }, defaultAgent: "claude-code")
        #expect(!rest.contains { $0.id.contains("queued:") })
        built.queueHeld = true
        let held = built.rows(items: items, turns: turns.merging(["t1": try turn("interrupted")]) { $1 }, defaultAgent: "claude-code")
        #expect(held.suffix(3).map(\.id) == ["from:queued:t2", "queued:t2", "queued:t3"])
    }

    /// Exchanges one after another are one line, up to the one that told the user something,
    /// which shows under it; opened, each one's line, each opening by itself. A schedule's turn
    /// that told the user something shows it too.
    @Test func aCoordinatorsExchangesInARowAreOneLine() throws {
        func turn(_ id: String, position: Int, relay: Bool, alert: String? = nil) throws -> Turn {
            let ext = relay ? #","ext":{"relay":{"kind":"message"}}"# : #","ext":{"automation":{"reason":"scheduled"}}"#
            var turn = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"\#(id)","conversationId":"c1","position":\#(position),"status":"completed","agent":"claude-code","createdAt":"2026-01-01T00:00:00.000Z"\#(ext)}"#.utf8))
            turn.alert = alert
            return turn
        }
        let role: JSONValue = ["kind": "agent", "conversationId": "role"]
        let items = [
            item("u1", "user", turn: "t1", position: 0, ["text": "一", "from": role]), item("a1", "assistant", turn: "t1", position: 1, ["text": "收到一"]),
            item("u2", "user", turn: "t2", position: 2, ["text": "二", "from": role]), item("a2", "assistant", turn: "t2", position: 3, ["text": "收到二"]),
            item("u3", "user", turn: "t3", position: 4, ["text": "三", "from": ["kind": "agent", "conversationId": "other"]]),
            item("a3", "assistant", turn: "t3", position: 5, ["text": "收到三"]),
            item("u4", "user", turn: "t4", position: 6, ["text": "定时", "from": ["kind": "extension", "name": "automation"]]),
            item("a4", "assistant", turn: "t4", position: 7, ["text": "汇总"])
        ]
        let turns = ["t1": try turn("t1", position: 0, relay: true), "t2": try turn("t2", position: 1, relay: true),
                     "t3": try turn("t3", position: 2, relay: true, alert: "装好了"), "t4": try turn("t4", position: 3, relay: false, alert: "今晚的安装汇总")]
        var built = builder()
        built.senders = ["role": "OrZen · 对话正文", "other": "OrZen · Host 与对话协作"]
        built.foldsExchanges = true
        let folded = built.rows(items: items, turns: turns, defaultAgent: "claude-code").map(\.id).filter { !$0.hasPrefix("actions") }
        #expect(folded == ["exchanges:t1", "alert:t3#0", "from:u4", "a4#0", "alert:t4#0"])
        guard case .step(let line) = built.rows(items: items, turns: turns, defaultAgent: "claude-code")[0].content else { return #expect(Bool(false)) }
        #expect(line.what == "对话正文, Host 与对话协作 · 3 messages" && line.link == nil)
        built.openedSteps = ["exchanges:t1", "u2"]
        let open = built.rows(items: items, turns: turns, defaultAgent: "claude-code")
        #expect(Array(open.map(\.id).filter { !$0.hasPrefix("actions") }.prefix(8)) == ["exchanges:t1", "from:u1", "from:u2", "u2", "reply:t2", "a2#0", "from:u3", "alert:t3#0"])
        #expect(open[1].gap == .step, "每一轮的行紧挨着")
    }

    /// A schedule's turns that found nothing new fold into their line in any conversation, those
    /// in a row into one; one that told the user something, or that the user wrote into, does not.
    @Test func schedulesThatFoundNothingNewFoldAway() throws {
        func turn(_ id: String, position: Int, nothingNew: Bool) throws -> Turn {
            let flag = nothingNew ? #","nothingNew":true"# : ""
            return try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"\#(id)","conversationId":"c1","position":\#(position),"status":"completed","agent":"claude-code","createdAt":"2026-01-01T00:00:00.000Z","ext":{"automation":{"reason":"scheduled"\#(flag)}}}"#.utf8))
        }
        let schedule: JSONValue = ["kind": "extension", "name": "automation"]
        let items = [
            item("u1", "user", turn: "t1", position: 0, ["text": "看一下构建", "from": schedule]),
            item("c1", "command", turn: "t1", position: 1, ["command": "ls"]), item("a1", "assistant", turn: "t1", position: 2, ["text": "没有变化"]),
            item("u2", "user", turn: "t2", position: 3, ["text": "看一下构建", "from": schedule]), item("a2", "assistant", turn: "t2", position: 4, ["text": "没有变化"]),
            item("u3", "user", turn: "t3", position: 5, ["text": "看一下构建", "from": schedule]), item("a3", "assistant", turn: "t3", position: 6, ["text": "构建失败了"]),
            item("u4", "user", turn: "t4", position: 7, ["text": "看一下构建", "from": schedule]),
            item("u5", "user", turn: "t4", position: 8, ["text": "顺便看看日志", "from": ["kind": "user"]]), item("a4", "assistant", turn: "t4", position: 9, ["text": "日志正常"])
        ]
        let turns = ["t1": try turn("t1", position: 0, nothingNew: true), "t2": try turn("t2", position: 1, nothingNew: true),
                     "t3": try turn("t3", position: 2, nothingNew: false), "t4": try turn("t4", position: 3, nothingNew: true)]
        var built = builder()
        let rows = built.rows(items: items, turns: turns, defaultAgent: "claude-code")
        let folded = rows.map(\.id).filter { !$0.hasPrefix("actions") }
        #expect(folded == ["exchanges:t1", "from:u3", "a3#0", "from:u4", "u5", "a4#0"], "不是协调对话也收起；有内容的、用户插话的照常")
        guard case .step(let line) = rows[0].content else { return #expect(Bool(false)) }
        #expect(line.what.hasSuffix(" · 2 messages") && line.link == nil)
        built.openedSteps = ["exchanges:t1", "u2"]
        let open = built.rows(items: items, turns: turns, defaultAgent: "claude-code").map(\.id).filter { !$0.hasPrefix("actions") }
        #expect(Array(open.prefix(5)) == ["exchanges:t1", "from:u1", "from:u2", "u2", "a2#0"], "点开一轮看到消息和这一轮，没有“回复”")
        #expect(!open.contains("reply:t2"))
    }

    /// Several messages queued into one turn from elsewhere are one line, counted as a run of
    /// exchanges counts them: opened, each in its box, then the work and the answer; folded lines
    /// one after another keep together.
    @Test func severalMessagesInOneTurnAreOneLine() throws {
        let android: JSONValue = ["kind": "agent", "conversationId": "android"]
        func turn(_ id: String, position: Int, alert: String? = nil) throws -> Turn {
            var turn = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"\#(id)","conversationId":"c1","position":\#(position),"status":"completed","agent":"claude-code","createdAt":"2026-01-01T00:00:00.000Z","ext":{"relay":{"kind":"message"}}}"#.utf8))
            turn.alert = alert
            return turn
        }
        let items = [
            item("u1", "user", turn: "t1", position: 0, ["text": "一", "from": android]), item("u2", "user", turn: "t1", position: 1, ["text": "二", "from": android]),
            item("u3", "user", turn: "t1", position: 2, ["text": "三", "from": android]),
            item("c1", "command", turn: "t1", position: 3, ["command": "ls"]), item("a1", "assistant", turn: "t1", position: 4, ["text": "都收到了"])
        ]
        var built = builder()
        built.senders = ["android": "IFN · Android 界面与发布"]
        built.foldsExchanges = true
        let told = ["t1": try turn("t1", position: 0, alert: "1.0.34 已发布")]
        let folded = built.rows(items: items, turns: told, defaultAgent: "claude-code")
        #expect(folded.map(\.id) == ["from:u1", "alert:t1#0"], "三条只占一行，写给用户的话在后面")
        guard case .step(let line) = folded[0].content else { return #expect(Bool(false)) }
        #expect(line.what == "Android 界面与发布 · 3 messages" && line.link == "android" && line.key == "u1")
        built.openedSteps = ["u1"]
        let open = built.rows(items: items, turns: told, defaultAgent: "claude-code")
        #expect(open.map(\.id).filter { !$0.hasPrefix("actions") } == ["from:u1", "u1", "u2", "u3", "header:t1", "reply:t1", "a1#0", "alert:t1#0"])
        guard case .user(let second) = open[2].content else { return #expect(Bool(false)) }
        guard case .user(let third) = open[3].content else { return #expect(Bool(false)) }
        #expect(second.relayed && second.folds == "u1" && open[2].gap == .item, "收起任何一条都收起这一行")
        #expect(!second.foldMark && third.foldMark, "收起的箭头只在最后一条后面")
        // Two turns in a row, the second of two messages: four messages, one line.
        let more = items + [item("u4", "user", turn: "t2", position: 5, ["text": "四", "from": android]), item("a2", "assistant", turn: "t2", position: 6, ["text": "好"])]
        built.openedSteps = []
        let run = built.rows(items: more, turns: ["t1": try turn("t1", position: 0), "t2": try turn("t2", position: 1)], defaultAgent: "claude-code")
        guard case .step(let runLine) = run[0].content else { return #expect(Bool(false)) }
        #expect(runLine.what == "Android 界面与发布 · 4 messages", "跨轮合并按条数算")
        // A schedule's turn right after: the two folded lines keep together.
        let scheduled = items + [item("u5", "user", turn: "t2", position: 5, ["text": "定时", "from": ["kind": "extension", "name": "automation"]])]
        var schedule = try turn("t2", position: 1)
        schedule.ext = ["automation": ["reason": "scheduled"]]
        let lines = built.rows(items: scheduled, turns: ["t1": try turn("t1", position: 0), "t2": schedule], defaultAgent: "claude-code")
        #expect(Array(lines.map(\.id).prefix(2)) == ["from:u1", "from:u5"] && lines[1].gap == .step, "折叠的行紧挨着")
        // In a role's conversation too.
        built.foldsExchanges = false
        let role = built.rows(items: items, turns: told, defaultAgent: "claude-code").map(\.id).filter { !$0.hasPrefix("actions") }
        #expect(role == ["from:u1", "header:t1", "a1#0", "alert:t1#0"])
    }

    /// What a turn told the user shows its pictures by the copies the Host kept of them, as an
    /// answer does: a file in the agent's own folder is not one the app can read.
    @Test func whatATurnToldTheUserShowsItsKeptPictures() throws {
        var turn = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"t1","conversationId":"c1","position":0,"status":"completed","agent":"claude-code","createdAt":"2026-01-01T00:00:00.000Z","ext":{"relay":{"kind":"message"}},"alert":"页脚效果：\n\n![电脑宽度](/tmp/agent/footer.png)","alertMedia":[{"id":"k1","name":"footer.png","mimeType":"image/png","size":6,"source":"/tmp/agent/footer.png"}]}"#.utf8))
        var built = builder()
        built.senders = ["role": "IFN · 用户体验"]
        built.foldsExchanges = true
        let items = [item("u1", "user", position: 0, ["text": "看页脚", "from": ["kind": "agent", "conversationId": "role"]]),
                     item("a1", "assistant", position: 1, ["text": "好"])]
        let rows = built.rows(items: items, turns: ["t1": turn], defaultAgent: "claude-code")
        let pictures = rows.compactMap { row -> MediaRef? in if case .block(.media(let refs)) = row.content { refs.first } else { nil } }
        #expect(pictures.first?.attachment?.id == "k1", "用 Host 留的副本")
        turn.alertMedia = nil
        let unkept = built.rows(items: items, turns: ["t1": turn], defaultAgent: "claude-code")
        #expect(unkept.contains { if case .block(.media(let refs)) = $0.content { refs.first?.attachment == nil } else { false } }, "没留副本时按路径")
    }

    /// A message the user typed into an exchange while it ran is in sight, the moment it is there;
    /// what came before stays folded into the exchange's line, and from there the turn is the
    /// user's, laid out as one they started, its answer in sight; what it told the user after that.
    /// Such a turn ends a run of exchanges.
    @Test func whatTheUserTypedIntoAnExchangeIsInSight() throws {
        func turn(_ id: String, position: Int, status: String = "completed", alert: String? = nil) throws -> Turn {
            var turn = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"\#(id)","conversationId":"c1","position":\#(position),"status":"\#(status)","agent":"claude-code","createdAt":"2026-01-01T00:00:00.000Z","ext":{"relay":{"kind":"message"}}}"#.utf8))
            turn.alert = alert
            return turn
        }
        let role: JSONValue = ["kind": "agent", "conversationId": "role"]
        var built = builder()
        built.senders = ["role": "OrZen · Agent 接入"]
        built.foldsExchanges = true
        let started = [item("u1", "user", position: 0, ["text": "甲乙丙", "from": role]), item("c1", "command", position: 1, ["command": "ls"]),
                       item("u2", "user", position: 2, ["text": "丁戊", "from": ["kind": "user"]])]
        let running = built.rows(items: started, turns: ["t1": try turn("t1", position: 0, status: "running")], defaultAgent: "claude-code").map(\.id)
        #expect(running == ["from:u1", "u2", "header:t1"], "刚发出就在外面，这一轮算用户的：\(running)")
        let ended = started + [item("c2", "command", position: 3, ["command": "pwd"]), item("a1", "assistant", position: 4, ["text": "己庚"])]
        let told = ["t1": try turn("t1", position: 0, alert: "辛壬")]
        let shown = built.rows(items: ended, turns: told, defaultAgent: "claude-code").map(\.id)
        #expect(shown == ["from:u1", "u2", "header:t1", "a1#0", "actions:t1", "alert:t1#0"], "回答不收起，写给用户的话在后面：\(shown)")
        #expect(!shown.contains("replied:t1"))
        built.openedSteps = ["u1"]
        let opened = built.rows(items: ended, turns: told, defaultAgent: "claude-code").map(\.id)
        #expect(opened.prefix(4).elementsEqual(["from:u1", "u1", "steps:c1", "u2"]) || opened.prefix(4).elementsEqual(["from:u1", "u1", "c1", "u2"]), "\(opened)")
        #expect(opened.contains("header:t1") && opened.contains("a1#0"))
        // After an exchange before it: one line for both, the user's part under it.
        built.openedSteps = []
        let before = [item("u0", "user", turn: "t0", position: -2, ["text": "第一项", "from": role]), item("a0", "assistant", turn: "t0", position: -1, ["text": "收到"])]
        let run = built.rows(items: before + ended, turns: ["t0": try turn("t0", position: -1), "t1": try turn("t1", position: 0)], defaultAgent: "claude-code")
        #expect(run.map(\.id) == ["exchanges:t0", "u2", "header:t1", "a1#0", "actions:t1"], "\(run.map(\.id))")
        guard case .step(let line) = run[0].content else { return #expect(Bool(false)) }
        #expect(line.what == "Agent 接入 · 2 messages")
    }

    /// Whatever the user did not type says where it came from: the Host continuing on its own, a
    /// schedule, the task board on the user's behalf, an extension by its name. What the user typed
    /// has no such line.
    @Test func messagesTheUserDidNotTypeSayWhere() throws {
        func source(_ from: JSONValue, reason: String? = nil) throws -> (line: Step?, message: UserMessage?) {
            var turn = try self.turn("completed")
            if let reason { turn.ext = ["automation": ["reason": .string(reason)]] }
            let rows = builder(opened: ["u1"]).rows(items: [item("u1", "user", position: 0, ["text": "继续", "from": from])], turns: ["t1": turn], defaultAgent: "claude-code")
            var line: Step?, message: UserMessage?
            for row in rows {
                if case .step(let step) = row.content, row.id == "from:u1" { line = step }
                if case .user(let user) = row.content { message = user }
            }
            return (line, message)
        }
        let restart = try source(["kind": "extension", "name": "automation"], reason: "host_restart")
        #expect(restart.line?.what == "Auto-continue · after the Host restarted")
        #expect(restart.line?.link == nil && restart.message?.relayed == true)
        #expect(try source(["kind": "extension", "name": "automation"], reason: "scheduled").line?.what == "Scheduled message")
        let board = try source(["kind": "user", "client": "iPhone", "via": "relay"])
        #expect(board.line?.what == "Task board" && board.message?.relayed == true)
        #expect(try source(["kind": "extension", "name": "ucu"]).line?.what == "ucu")
        let typed = try source(["kind": "user", "client": "iPhone"])
        #expect(typed.line == nil && typed.message?.relayed == false, "用户打的字不变")
    }

    /// A running turn's work in the order it happened: the steps before a reply on one line saying
    /// what they did, the reply, and the line of the steps it works on now, saying the newest.
    @Test func runningTurnShowsItsWorkInOrder() throws {
        var items = exchange
        items.append(item("c2", "command", position: 5, status: "running", ["command": "git status"]))
        let rows = try laidOut(items, "running")
        #expect(rows.map(\.id) == ["u1", "header:t1", "steps:s1", "a1#0", "a1#1", "steps:c2", "summary:t1:files"])
        #expect(rows[2].gap == .stepsEdge && rows[5].gap == .item)
        guard case .step(let done) = rows[2].content, case .step(let now) = rows[5].content else { Issue.record("no steps"); return }
        #expect(done.counts.map(\.icon) == [.read, .command, .edit] && done.counts.allSatisfy { $0.count == 1 } && done.icon == .read)
        #expect(done.added == 1 && done.removed == 0)
        #expect(done.opens && !done.opened && done.key == "steps:s1" && done.members == ["s1", "c1", "f1"])
        #expect(now.icon == .command && now.what == "git status" && now.glyph == .running && now.key == "c2")
        items.append(item("s2", "search", position: 6, status: "running", ["tool": "Read", "path": "/work/app/README.md"]))
        let more = try laidOut(items, "running")
        guard case .step(let newest) = more.first(where: { $0.id == "steps:c2" })?.content else { Issue.record("no line"); return }
        #expect(newest.icon == .read && newest.what == "README.md" && newest.members == ["c2", "s2"])
        // Opened, each step follows its line.
        let opened = try laidOut(items, "running", opened: ["steps:s1"])
        #expect(Array(opened.map(\.id)[2...5]) == ["steps:s1", "s1", "c1", "f1"])
    }

    /// What Codex says along the way reads in its place while the work shows; folded, only the
    /// answer stays, and the fold counts what it holds.
    @Test func commentaryReadsInOrderAndFoldsWithTheWork() throws {
        let items = [
            item("u1", "user", position: 0, ["text": "看看测试"]),
            item("a0", "assistant", position: 1, ["text": "先跑一遍", "phase": "commentary"]),
            item("c1", "command", position: 2, ["command": "npm test", "exitCode": 0]),
            item("a1", "assistant", position: 3, ["text": "都过了", "phase": "final_answer"])
        ]
        let folded = try laidOut(items)
        #expect(folded.map(\.id) == ["u1", "header:t1", "a1#0"])
        guard case .header(let header) = folded[1].content else { Issue.record("no header"); return }
        #expect(header.steps == 2 && !header.expanded)
        let opened = try laidOut(items, toggled: ["t1"])
        #expect(opened.map(\.id) == ["u1", "header:t1", "a0#0", "steps:c1", "a1#0"])
    }

    /// A message sent while the turn ran is part of its work: folded with it when the turn is done,
    /// where it was sent once the work is in sight. One that came after the answer stays in sight
    /// after it.
    @Test func messageSentMidTurnFoldsWithTheWork() throws {
        let joined = [
            item("u1", "user", position: 0, ["text": "加上校验"]),
            item("c1", "command", position: 1, ["command": "npm test", "exitCode": 0]),
            item("u2", "user", position: 2, ["text": "也检查邮箱"]),
            item("a1", "assistant", position: 3, ["text": "加好了"])
        ]
        let rows = try laidOut(joined)
        #expect(rows.map(\.id) == ["u1", "header:t1", "a1#0"])
        guard case .header(let header) = rows[1].content else { Issue.record("no header"); return }
        #expect(header.steps == 2)
        // With the work in sight, while it runs or opened, it stands among it, the reply under it.
        let running = try laidOut(joined, "running")
        #expect(running.map(\.id) == ["u1", "header:t1", "steps:c1", "u2", "a1#0"])
        guard case .user(let first) = running[0].content, case .user(let joinedMessage) = running[3].content else { Issue.record("no messages"); return }
        #expect(!first.joined && joinedMessage.joined)
        let opened = try laidOut(joined, toggled: ["t1"])
        #expect(opened.map(\.id) == running.map(\.id))
        // Only messages sent while it worked, and nothing else to fold: the line is there to open.
        let talk = [
            item("u1", "user", position: 0, ["text": "加上校验"]),
            item("r1", "reasoning", position: 1, ["text": ""]),
            item("u2", "user", position: 2, ["text": "也检查邮箱"]),
            item("a1", "assistant", position: 3, ["text": "加好了"])
        ]
        let quiet = try laidOut(talk)
        #expect(quiet.map(\.id) == ["u1", "header:t1", "a1#0"])
        let late = [
            item("u1", "user", position: 0, ["text": "加上校验"]),
            item("a1", "assistant", position: 1, ["text": "正在加"]),
            item("u2", "user", position: 2, ["text": "也检查邮箱"])
        ]
        let stopped = try laidOut(late, "interrupted")
        // Stopped: said under the answer's last words; the message that came too late follows.
        #expect(stopped.map(\.id) == ["u1", "a1#0", "stopped:t1", "u2"])
        // Stopped with no answer: every message sent during the turn folds with its work; opened,
        // one after the last of the work follows the stop.
        let cut = [
            item("u1", "user", position: 0, ["text": "加上校验"]),
            item("c1", "command", position: 1, ["command": "npm test", "exitCode": 0]),
            item("u2", "user", position: 2, ["text": "也检查邮箱"]),
            item("c2", "command", position: 3, ["command": "npm run lint", "exitCode": 0]),
            item("u3", "user", position: 4, ["text": "算了"])
        ]
        let cutRows = try laidOut(cut, "interrupted")
        #expect(cutRows.map(\.id) == ["u1", "header:t1", "stopped:t1"])
        let cutOpened = try laidOut(cut, "interrupted", toggled: ["t1"])
        #expect(cutOpened.map(\.id) == ["u1", "header:t1", "steps:c1", "u2", "steps:c2", "stopped:t1", "u3"])
        // An empty reply, as Codex leaves for a question it asks without waiting, is no answer:
        // the messages after it still fold.
        let asked = [
            item("u1", "user", position: 0, ["text": "加上校验"]),
            item("a1", "assistant", position: 1, ["text": "正在加", "phase": "commentary"]),
            item("a2", "assistant", position: 2, ["text": ""]),
            item("u2", "user", position: 3, ["text": "说完了"]),
            item("c1", "command", position: 4, ["command": "npm test", "exitCode": 0])
        ]
        let askedRows = try laidOut(asked, "interrupted")
        #expect(askedRows.map(\.id) == ["u1", "header:t1", "stopped:t1"])
    }

    /// A plain answer by the same agent has no line above it; a turn by another agent names it.
    @Test func headerOnlyWhenItSaysSomething() throws {
        var second = try turn("completed")
        second.id = "t2"
        second.agent = "codex"
        let items = exchange + [
            item("u2", "user", turn: "t2", position: 5, ["text": "再看看"]),
            item("a2", "assistant", turn: "t2", position: 6, ["text": "好"]),
            item("u3", "user", turn: "t3", position: 7, ["text": "谢谢"]),
            item("a3", "assistant", turn: "t3", position: 8, ["text": "不客气"])
        ]
        var third = second
        third.id = "t3"
        let rows = builder().rows(items: items, turns: ["t1": try turn("completed"), "t2": second, "t3": third], defaultAgent: "claude-code")
        guard case .header(let first) = rows.first(where: { $0.id == "header:t1" })?.content,
              case .header(let switched) = rows.first(where: { $0.id == "header:t2" })?.content else { Issue.record("no headers"); return }
        #expect(!first.showsAgent && switched.showsAgent && switched.agent == "codex")
        #expect(!rows.contains { $0.id == "header:t3" })
        #expect(rows.first { $0.id == "a3#0" }?.gap == .turn)
    }

    /// The turn's snapshot becomes its changes line (none when nothing changed), and a permission
    /// you gave for a call the turn shows is not a step of its own.
    @Test func snapshotIsTheChangesLine() throws {
        var items = exchange
        items.append(item("r1", "request", position: 5, status: "answered",
                          ["request": "permission", "toolItemId": "c1", "answer": ["decision": "allow"]]))
        items.append(item("k1", "x.checkpoints.turn", position: 6, ["files": [["path": "src/form.ts", "added": 3, "removed": 1],
                                                                              ["path": "README.md", "added": 2, "removed": 0]], "total": 2]))
        let rows = try allRows(items, toggled: ["t1"], opened: ["k1"])
        #expect(!rows.contains { $0.id == "r1" || $0.id == "k1" })
        // On the line of the answer's actions, at its start.
        guard case .actions(let actions) = rows.first(where: { $0.id == "actions:t1" })?.content, let changes = actions.files else {
            Issue.record("no changes on the actions' line"); return
        }
        #expect(!rows.contains { $0.id == "summary:t1:files" })
        #expect(changes.icon == .files && changes.added == 5 && changes.removed == 1 && changes.opened)
        // Opened, a line for each file, its folder quieter, opening its changes.
        #expect(Array(rows.suffix(2)).map(\.id) == ["k1#file0", "k1#file1"])
        guard case .step(let form) = rows[rows.count - 2].content else { Issue.record("no file"); return }
        #expect(form.what == "form.ts" && form.note == "src" && form.added == 3 && form.removed == 1 && form.diffPath == "src/form.ts" && form.diffTurn == "t1")

        items[items.count - 1].data = ["files": [], "total": 0]
        let quiet = try laidOut(items)
        #expect(!quiet.contains { $0.id == "summary:t1:files" })
    }

    /// The copies the Host kept reach the blocks; a tool's own show under its step.
    @Test func keptCopiesReachTheRows() {
        let copy: JSONValue = ["id": "k1", "name": "a.mp4", "mimeType": "video/mp4", "size": 3, "source": "a.mp4"]
        let answer = item("i1", "assistant", position: 0, ["text": "![a](a.mp4)", "media": [copy]])
        let block = builder().rows(items: [answer], turns: [:], defaultAgent: "claude-code").compactMap { row -> MarkdownBlock? in
            if case .block(let block) = row.content { return block }
            return nil
        }
        guard case .media(let refs)? = block.first else { Issue.record("no media block"); return }
        #expect(refs[0].attachment?.id == "k1")
        let shot = item("i2", "tool", position: 1, ["output": "好", "media": [["id": "k2", "name": "image-1.png", "mimeType": "image/png", "size": 3, "source": JSONValue.null]]])
        let details = builder().details(shot).before
        #expect(details.last?.style == .image && details.last?.attachment?.id == "k2")
    }

    /// Paths read from the conversation's folder, and a home folder as `~` on whichever machine
    /// the conversation is.
    /// A line of several steps counts each kind under its icon: past three kinds, the three with
    /// most and how many steps more; failures said apart; thinking not counted.
    @Test func severalStepsAreCountedByKind() throws {
        var items = [item("u1", "user", position: 0, ["text": "看看"])]
        for index in 1...3 { items.append(item("c\(index)", "command", position: index, ["command": "ls", "exitCode": index == 3 ? 1 : 0])) }
        items.append(item("s1", "search", position: 4, ["tool": "Read", "path": "/work/app/a.swift"]))
        items.append(item("s2", "search", position: 5, ["tool": "Read", "path": "/work/app/b.swift"]))
        items.append(item("g1", "search", position: 6, ["tool": "Grep", "pattern": "glass"]))
        items.append(item("m1", "tool", position: 7, status: "failed", ["name": "get_app_state", "server": "ucu"]))
        items.append(item("r1", "reasoning", position: 8, ["text": "想一想"]))
        items.append(item("a1", "assistant", position: 9, ["text": "好了"]))
        let rows = try laidOut(items, toggled: ["t1"])
        guard case .step(let line) = rows.first(where: { $0.id == "steps:c1" })?.content else { Issue.record("no line"); return }
        #expect(line.counts.map(\.icon) == [.command, .read, .search] || line.counts.map(\.icon) == [.command, .read, .tool])
        #expect(line.counts.first?.count == 3 && line.more == 1 && line.failed == 2)
    }

    /// Reading a file says the file, whatever the agent calls it (as agy 1.5.29 and Pi send it): it
    /// read as a search with "68 个" found, the file's lines counted. A search stays one.
    @Test func readingAFileSaysTheFile() throws {
        let output = "Showing lines 1 to 3 of 3\n1: a\n2: b\n3: c"
        let file = item("s1", "search", position: 1, [
            "tool": "File /work/app/src/form.ts", "title": "File /work/app/src/form.ts", "path": "/work/app/src/form.ts",
            "input": ["Path": "/work/app/src/form.ts", "StartLine": 1, "EndLine": 3], "output": .string(output)
        ])
        let pi = item("s2", "search", position: 2, ["tool": "read", "path": "/work/app/b.swift", "input": ["path": "/work/app/b.swift"], "output": "a\nb"])
        let web = item("s3", "search", position: 3, [
            "tool": "\"glass\" on Web", "title": "\"glass\" on Web", "pattern": "glass", "input": ["query": "glass"], "output": "a\nb"
        ])
        let list = item("s4", "search", position: 4, ["tool": "ls", "path": "/work/app", "input": ["path": "/work/app"], "output": "a\nb"])
        let grep = item("s5", "search", position: 5, ["tool": "Grep", "pattern": "glass", "path": "/work/app", "output": "a\nb"])
        let lines = [file, pi, web, list, grep].map { builder().step($0) }
        #expect(lines.map(\.icon) == [.read, .read, .web, .find, .search])
        #expect(lines.prefix(3).map(\.what) == ["form.ts", "b.swift", "glass"])
        #expect(lines.prefix(3).allSatisfy { $0.after.isEmpty } && !lines[3].after.isEmpty && !lines[4].after.isEmpty)
        #expect(builder().summary(of: [file, pi, web]).counts.map(\.icon) == [.read, .web])
    }

    /// Bold written the Chinese way, a mark before its closing stars and a word right after them,
    /// is bold; code keeps its stars.
    @Test func boldEndingInAMarkIsBold() {
        guard case .paragraph(let runs) = MarkdownBlocks.parse("**原因：**顶栏和待办之间").first else { Issue.record("no paragraph"); return }
        #expect(runs.first?.bold == true && runs.first?.text == "原因" && runs.map(\.text).joined() == "原因：顶栏和待办之间")
        guard case .paragraph(let code) = MarkdownBlocks.parse("运行 `a**b：**c` 就好").first else { Issue.record("no paragraph"); return }
        #expect(code.contains { $0.code && $0.text == "a**b：**c" })
        #expect(MarkdownBlocks.closingEmphasis("**Cause:** the bar") == "**Cause:** the bar")
    }

    /// A command's line keeps what it runs: no change of folder or variables before it, paths by
    /// their names, a script handed in named as one.
    @Test func commandsAreShortened() {
        #expect(TranscriptBuilder.shortCommand("cd App/MailPaper && grep -n poem Features/Home/HomeView.swift") == "grep -n poem HomeView.swift")
        #expect(TranscriptBuilder.shortCommand("S=/private/tmp/x; xcrun simctl io booted screenshot $S/a.png") == "xcrun simctl io booted screenshot a.png")
        #expect(TranscriptBuilder.shortCommand("python3 - <<'EOF'\nprint(1)\nEOF").hasPrefix("python3 "))
        #expect(TranscriptBuilder.shortCommand("curl https://example.com/a/b") == "curl https://example.com/a/b")
        #expect(TranscriptBuilder.shortCommand("sed -i '' 's/a b/c/' \"x/y z.swift\"") == "sed -i '' 's/a b/c/' \"x/y z.swift\"")
        #expect(TranscriptBuilder.shortCommand("pkill -f \"Debug/MailPaper.app\"") == "pkill -f \"MailPaper.app\"")
        // A variable set from a command's output is setting up too, the parentheses kept whole.
        #expect(TranscriptBuilder.shortCommand("cd App && before=$(security find-identity -v | tail -1) && echo \"$before\"") == "echo \"$before\"")
        // A path followed by what ends the command still goes by its name.
        #expect(TranscriptBuilder.shortCommand("cat ~/.claude/projects/x/memory/a.md; grep -n ios notes/signing.md") == "cat a.md; grep -n ios signing.md")
    }

    @Test func pathsAreShortened() {
        let built = builder()
        #expect(built.path("/work/app/src/a.ts") == "src/a.ts")
        #expect(built.path("/Users/me/notes.md") == "~/notes.md" && built.path("/home/me/x") == "~/x")
        #expect(built.path("/root/.codex/config.toml") == "~/.codex/config.toml")
        #expect(built.path("/Users/Shared/a") == "/Users/Shared/a" && built.path("/var/root/a") == "/var/root/a")
        #expect(built.shortPaths("cd /home/me/a && cat /work/app/b /var/root/c") == "cd ~/a && cat b /var/root/c")
    }

    @Test func emptyUserMessageGetsNoRow() throws {
        let items = [item("u0", "user", position: 0, ["text": "  \n"])] + exchange.map {
            item($0.id, $0.kind, position: $0.position + 1, $0.data)
        }
        let rows = try laidOut(items)
        #expect(!rows.contains { $0.id == "u0" })
        #expect(rows.first?.id == "u1")
    }

    /// Opened, a finished turn shows its work as it was while it ran, its steps folded on their line.
    @Test func togglingOpensAFinishedTurn() throws {
        let rows = try laidOut(exchange, toggled: ["t1"])
        #expect(rows.map(\.id) == ["u1", "header:t1", "steps:s1", "a1#0", "a1#1", "summary:t1:files"])
        let opened = try laidOut(exchange, toggled: ["t1"], opened: ["steps:s1"])
        guard case .step(let run) = opened.first(where: { $0.id == "c1" })?.content else { Issue.record("no step"); return }
        #expect(run.glyph == .dot && run.monospace)
    }

    /// An opened command shows what it printed, an opened edit its lines, and an opened subagent
    /// its task, its own steps one level in, then its result.
    @Test func openedStepsShowWhatTheyDid() throws {
        var items = exchange
        items[2].data = ["tool": "Bash", "command": "npm test", "exitCode": 0, "output": "12 passing"]
        items.append(item("g1", "subagent", position: 5, ["tool": "Task", "description": "查文档", "prompt": "找出用法", "output": "用法是 x"]))
        var inner = item("g2", "command", position: 6, ["command": "rg usage", "output": "a.md"])
        inner.parentId = "g1"
        items.append(inner)
        let rows = try laidOut(items, toggled: ["t1"], opened: ["steps:s1", "c1", "f1", "g1"])
        let ids = rows.map(\.id)
        #expect(ids.contains("c1#detail0") && ids.contains("f1#detail0"))
        guard case .detail(let output) = rows.first(where: { $0.id == "c1#detail0" })?.content,
              case .detail(let edit) = rows.first(where: { $0.id == "f1#detail0" })?.content else { Issue.record("no details"); return }
        #expect(output.title == "$ npm test" && output.text == "12 passing")
        #expect(edit.style == .diff && edit.title == "src/form.ts" && edit.text == " a\n+b")
        let subagent = ids.firstIndex(of: "g1")!
        #expect(Array(ids[subagent...].prefix(4)) == ["g1", "g1#detail0", "g2", "g1#detail1"])
        guard case .step(let child) = rows[subagent + 2].content else { Issue.record("no child step"); return }
        #expect(child.depth == 1 && child.opens && !child.opened)
    }

    /// An agent's requests waiting are asked in the composer, not as cards: the composer reads
    /// the first in a card's words.
    @Test func agentRequestsAreAskedInTheComposer() throws {
        var items = Array(exchange.prefix(2))
        items.append(item("r1", "request", position: 2, status: "pending",
                          ["request": "permission", "action": "command", "tool": "Bash", "input": ["command": "git push"], "canAllowForSession": true]))
        items.append(item("r2", "request", position: 3, status: "pending",
                          ["request": "permission", "action": "file_change", "tool": "Write", "title": "写入 config.json", "input": [:], "canAllowForSession": false]))
        let rows = try laidOut(items, "running")
        #expect(!rows.contains { $0.id == "r1" || $0.id == "r2" })
        let card = TranscriptBuilder.request(items[2], cwd: "")
        #expect(card.itemId == "r1")
        #expect(card.kind == .permission(title: "Wants to run a command", body: "git push", why: "", monospace: true, allowForSession: [], diff: ""))
    }

    /// A request outside any turn does not split the turn it comes during: waiting it is asked in
    /// the composer, with the extension's buttons, picture and note; answered it reads among the
    /// turn's steps by the button pressed.
    @Test func requestsOutsideATurnStayOutOfTheWay() throws {
        var items = Array(exchange.prefix(2))
        let choices: JSONValue = [["id": "deny", "label": "拒绝"], ["id": "allow", "label": "允许", "style": "primary", "password": true]]
        items.append(Item(id: "r1", conversationId: "c1", turnId: nil, position: 2, kind: "request", status: "pending",
                          data: ["request": "permission", "title": "想操作 Notes", "description": "说明", "choices": choices, "passwordRejected": true,
                                 "image": ["method": "demo.picture", "params": ["id": "r1"]]]))
        items.append(item("c1", "command", position: 3, ["tool": "Bash", "command": "npm test", "exitCode": 0]))
        let waiting = try laidOut(items, "running")
        #expect(waiting.filter { $0.id == "header:t1" }.count == 1 && !waiting.contains { $0.id == "r1" })
        let card = TranscriptBuilder.request(items[2], cwd: "")
        #expect(card.itemId == "r1" && card.kind == .choices(title: "想操作 Notes", body: "说明"))
        #expect(card.choices.map(\.id) == ["deny", "allow"] && card.choices[1].style == "primary" && card.choices[1].password)
        #expect(card.passwordRejected && card.imageMethod == "demo.picture" && card.imageParams["id"] == "r1")

        items[2].status = "answered"
        items[2].data = ["request": "permission", "title": "想操作 Notes", "choices": choices, "answer": ["choice": "allow"]]
        let answered = try laidOut(items, "running")
        guard let row = answered.first(where: { $0.id == "r1" }), case .step(let step) = row.content else { Issue.record("no step"); return }
        #expect(step.what == "想操作 Notes" && step.after == "允许")
    }

    /// With no turn at all, as in a conversation an extension keeps to ask in: what was answered
    /// reads as a step, what waits is asked in the composer.
    @Test func aRequestCanBeAllAConversationHas() {
        let choices: JSONValue = [["id": "allow", "label": "允许"]]
        let open = Item(id: "r1", conversationId: "c1", turnId: nil, position: 0, kind: "request", status: "answered",
                        data: ["request": "permission", "title": "第一个", "choices": choices, "answer": ["choice": "allow"]])
        let waiting = Item(id: "r2", conversationId: "c1", turnId: nil, position: 1, kind: "request", status: "pending",
                           data: ["request": "permission", "title": "第二个", "choices": choices])
        let rows = builder().rows(items: [open, waiting], turns: [:], defaultAgent: "claude-code")
        #expect(rows.map(\.id) == ["r1"])
        guard case .step = rows[0].content else { Issue.record("rows"); return }
    }

    /// A plan waiting for you reads as an answer, asked in the composer; its own step and the plan file
    /// are not repeated, nor counted as a change. Answered, the plan's line says how.
    @Test func planReadsInFullUntilAnswered() throws {
        var items = Array(exchange.prefix(1))
        items.append(item("w1", "file_change", position: 1, ["tool": "Write", "changes": [["path": "/home/me/.claude/plans/p.md", "kind": "add"]]]))
        items.append(item("p1", "plan", position: 2, status: "running", ["tool": "ExitPlanMode", "text": "# 加校验\n\n1. 改表单"]))
        items.append(item("r1", "request", position: 3, status: "pending", ["request": "plan", "plan": "# 加校验\n\n1. 改表单"]))
        let waiting = try laidOut(items, "running")
        #expect(waiting.map(\.id) == ["u1", "header:t1", "steps:w1", "r1#plan0", "r1#plan1"])
        guard case .step(let write) = waiting[2].content else { Issue.record("rows"); return }
        #expect(write.icon == .plan && TranscriptBuilder.request(items[3], cwd: "").kind == .plan)

        items[2].status = "completed"
        items[3].status = "answered"
        items[3].data = ["request": "plan", "plan": "# 加校验", "answer": ["decision": "deny", "message": "先写测试"]]
        let answered = try laidOut(items, "running")
        #expect(answered.map(\.id) == ["u1", "header:t1", "steps:w1", "p1"])
        guard case .step(let plan) = answered[3].content else { Issue.record("no plan step"); return }
        #expect(plan.what == "加校验" && plan.after == "先写测试" && plan.answered)
    }

    /// Answers read in the order the questions were asked, however they were keyed; several
    /// questions are counted on the line and open to each with its answer.
    @Test func answeredQuestionsKeepTheirOrder() throws {
        var items = Array(exchange.prefix(1))
        let questions: JSONValue = [["id": "q1", "question": "用什么格式？"], ["id": "q2", "question": "保留空行吗？"]]
        items.append(item("r1", "request", position: 1, status: "answered",
                          ["request": "question", "questions": questions, "answer": ["answers": ["q2": ["保留"], "q1": ["Markdown", "表格"]]]]))
        let rows = try laidOut(items, "running", opened: ["r1"])
        guard case .step(let line) = rows.first(where: { $0.id == "r1" })?.content else { Issue.record("no step"); return }
        #expect(line.what == "2 questions" && line.after == "Markdown, 表格 · 保留")
        let details = rows.compactMap { row -> StepDetail? in if case .detail(let detail) = row.content { detail } else { nil } }
        #expect(details.map(\.title) == ["用什么格式？", "保留空行吗？"] && details.map(\.text) == ["Markdown, 表格", "保留"])
    }

    /// A failure reads by its kind, the agent's words under it; one of no known kind in its own
    /// words; a model that cannot be used by its name, without the agent's words; a Host restart
    /// without the Host's words, which say the same.
    @Test func failuresSayWhatKind() throws {
        let items = Array(exchange.prefix(1)) + [
            item("e1", "error", position: 1, ["class": "transport", "message": "socket hang up\n at …"]),
            item("e2", "error", position: 2, ["class": "unknown", "message": "奇怪的错误"]),
            item("e3", "error", position: 3, ["class": "model", "message": "There's an issue with the selected model (opus)."]),
            item("e4", "error", position: 4, ["class": "host_restart", "message": "Host 已重启，这一轮已中断"])
        ]
        let rows = try laidOut(items, "failed")
        let notices = rows.compactMap { row -> Notice? in if case .notice(let notice) = row.content { notice } else { nil } }
        // The last turn failed: its failures can be sent again.
        var expected = [Notice(tone: .failure, text: "Lost the connection to the agent", detail: "socket hang up"),
                        Notice(tone: .failure, text: "奇怪的错误", detail: nil),
                        Notice(tone: .failure, text: "Can’t use model opus", detail: nil),
                        Notice(tone: .failure, text: "The Host restarted and this turn stopped", detail: nil)]
        for (index, kind) in ["transport", "unknown", "model", "host_restart"].enumerated() {
            expected[index].retry = true
            expected[index].failureClass = kind
        }
        #expect(notices == expected)
    }

    /// A turn that hit a limit, with a task waiting to send it on when the limit lifts: it says
    /// when, and offers to call that off instead of sending it again now.
    @Test func aLimitWithAResumeSaysWhenItContinues() throws {
        let items = Array(exchange.prefix(1)) + [item("e1", "error", position: 1, ["class": "usage_limit", "message": "额度用完"])]
        let due = Date().addingTimeInterval(3600)
        let task = HostTask(id: "task-1", kind: "automation.resume", conversationId: "c1", status: "scheduled",
                            dueAt: due.timeIntervalSince1970 * 1000, label: nil, seq: 1)
        let rows = builder().rows(items: items, turns: ["t1": try turn("failed")], defaultAgent: "claude-code", resume: task)
        let notice = rows.compactMap { row -> Notice? in if case .notice(let notice) = row.content { notice } else { nil } }.first
        #expect(notice?.resume == "task-1" && notice?.retry == false)
        #expect(notice?.detail == "Continues at \(TimeText.reset(due))")
        // Called off, the turn can be sent again by hand.
        var cancelled = task
        cancelled.status = "cancelled"
        let after = builder().rows(items: items, turns: ["t1": try turn("failed")], defaultAgent: "claude-code", resume: cancelled)
        let again = after.compactMap { row -> Notice? in if case .notice(let notice) = row.content { notice } else { nil } }.first
        #expect(again?.resume == nil && again?.retry == true)
    }

    /// A turn the Host's restart cut short can be sent again, as a failed one can.
    @Test func interruptedByRestartCanBeSentAgain() throws {
        let items = Array(exchange.prefix(1)) + [item("e1", "error", position: 1, ["class": "host_restart", "message": "Host 已重启，这一轮已中断"])]
        let rows = try laidOut(items, "interrupted")
        let notice = rows.compactMap { row -> Notice? in if case .notice(let notice) = row.content { notice } else { nil } }.first
        #expect(notice?.retry == true && notice?.text == "The Host restarted and this turn stopped")
        // Its failure says what happened; no stop is added.
        #expect(!rows.contains { $0.id == "stopped:t1" })
    }

    /// A rewound turn folds into one line; opened, its rows follow it, faded. A subagent's own
    /// items never become rows of their own.
    @Test func revertedTurnsFoldAndChildItemsAreHidden() throws {
        var reverted = try turn("completed")
        reverted.reverted = ["at": "2026-01-01T00:00:00.000Z"]
        var child = item("x1", "assistant", position: 9, ["text": "内部"])
        child.parentId = "s1"
        let rows = builder().rows(items: exchange + [child], turns: ["t1": reverted], defaultAgent: "claude-code")
        #expect(rows.map(\.id) == ["reverted:t1"])
        #expect(rows.first?.content == .reverted(RevertedTurns(key: "reverted:t1", count: 1, expanded: false)))
        let opened = builder(toggled: ["reverted:t1"]).rows(items: exchange + [child], turns: ["t1": reverted], defaultAgent: "claude-code")
        #expect(opened.first?.id == "reverted:t1" && opened.count > 1)
        #expect(opened.dropFirst().allSatisfy(\.faded) && !opened.contains { $0.id == "x1" })
    }

    /// The Host notes a turn's changed files once it has ended, which can be after the next turn's
    /// message: the note stays with its turn, and the next, rewound, folds into one line.
    @Test func lateNoteOfATurnDoesNotSplitTheNext() throws {
        var next = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"t2","conversationId":"c1","position":1,"status":"completed","agent":"claude-code","createdAt":"2026-01-01T00:01:00.000Z"}"#.utf8))
        next.reverted = ["at": "2026-01-01T00:02:00.000Z"]
        let items = [
            item("u1", "user", position: 0, ["text": "第一轮"]),
            item("a1", "assistant", position: 1, ["text": "好"]),
            item("u2", "user", turn: "t2", position: 2, ["text": "第二轮"]),
            item("k1", "x.checkpoints.turn", position: 3, ["files": []]),
            item("a2", "assistant", turn: "t2", position: 4, ["text": "也好"])
        ]
        let rows = builder().rows(items: items, turns: ["t1": try turn("completed"), "t2": next], defaultAgent: "claude-code")
        #expect(rows.filter { $0.id.hasPrefix("reverted:") }.map(\.id) == ["reverted:t2"])
        #expect(rows.last?.id == "reverted:t2")
    }

    @Test func fixtureConversationBuildsWithoutLosingItems() throws {
        let watch = try JSONDecoder().decode(WatchResult.self, from: Data(contentsOf: ProtocolFixtureTests.fixtures.appendingPathComponent("conversation.watch.result.json")))
        let turns = Dictionary(uniqueKeysWithValues: watch.turns.map { ($0.id, $0) })
        let rows = builder(toggled: Set(watch.turns.map(\.id))).rows(items: watch.items, turns: turns, defaultAgent: "fake")
        #expect(rows.first?.gap == RowGap.none)
        #expect(rows.contains { if case .notice(let notice) = $0.content { return notice.tone == .failure }; return false })
        #expect(Set(rows.map(\.id)).count == rows.count)
    }
}
