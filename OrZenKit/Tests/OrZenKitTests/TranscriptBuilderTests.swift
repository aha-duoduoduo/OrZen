import Foundation
import Testing
@testable import OrZenKit

struct TranscriptBuilderTests {
    func builder(toggled: Set<String> = [], opened: Set<String> = []) -> TranscriptBuilder {
        TranscriptBuilder(cwd: "/work/app", agentName: { $0 == "claude-code" ? "Claude Code" : $0 },
                          modelName: { model, _ in model }, toggled: toggled, openedSteps: opened,
                          markdown: { MarkdownBlocks.parse($0.text) })
    }

    func item(_ id: String, _ kind: String, turn: String = "t1", position: Int, status: String = "completed", _ data: JSONValue) -> Item {
        Item(id: id, conversationId: "c1", turnId: turn, position: position, kind: kind, status: status, data: data)
    }

    func laidOut(_ items: [Item], _ status: String = "completed", toggled: Set<String> = [], opened: Set<String> = []) throws -> [TranscriptRow] {
        try allRows(items, status, toggled: toggled, opened: opened).filter { if case .actions = $0.content { false } else { true } }
    }

    func allRows(_ items: [Item], _ status: String = "completed", toggled: Set<String> = [], opened: Set<String> = [],
                 configure: (inout TranscriptBuilder) -> Void = { _ in }) throws -> [TranscriptRow] {
        var builder = builder(toggled: toggled, opened: opened)
        configure(&builder)
        return builder.rows(items: items, turns: ["t1": try turn(status)], defaultAgent: "claude-code")
    }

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

    @Test func aCoordinatorsExchangesFoldIntoTheirLine() throws {
        func exchangeTurn(alert: String?) throws -> Turn {
            var turn = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"t1","conversationId":"c1","position":0,"status":"completed","agent":"claude-code","model":"opus","durationMs":34000,"createdAt":"2026-01-01T00:00:00.000Z","completedAt":"2026-01-01T00:00:34.000Z","ext":{"relay":{"kind":"message","from":"role"}}}"#.utf8))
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
        #expect(told.map(\.id) == ["from:u1", "alert:t1#0", "actions:t1"], "写给用户的话留在外面，时间和按钮在它下面")
        guard case .actions(let actions) = told.last?.content else { return #expect(Bool(false)) }
        #expect(actions.itemId == "alert:t1" && actions.time == "2026-01-01T00:00:34.000Z")
        var opened = built
        opened.openedSteps = ["u1"]
        let openTold = opened.rows(items: items, turns: ["t1": try exchangeTurn(alert: "用户体验的改动已合并，等你装")], defaultAgent: "claude-code").map(\.id)
        #expect(openTold.suffix(3) == ["a1#0", "alert:t1#0", "actions:t1"] && openTold.filter { $0.hasPrefix("actions") }.count == 1, "展开后只有一行按钮：\(openTold)")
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
            item("n4", "tool", turn: "t4", position: 7, ["tool": "mcp__orzen__notify_user"]),
            item("a4", "assistant", turn: "t4", position: 8, ["text": "已经通知你"])
        ]
        let turns = ["t1": try turn("t1", position: 0, relay: true), "t2": try turn("t2", position: 1, relay: true),
                     "t3": try turn("t3", position: 2, relay: true, alert: "装好了"), "t4": try turn("t4", position: 3, relay: false, alert: "今晚的安装汇总")]
        var built = builder()
        built.senders = ["role": "OrZen · 对话正文", "other": "OrZen · Host 与对话协作"]
        built.foldsExchanges = true
        let folded = built.rows(items: items, turns: turns, defaultAgent: "claude-code").map(\.id).filter { !$0.hasPrefix("actions") }
        #expect(folded == ["exchanges:t1", "alert:t3#0", "from:u4", "header:t4", "alert:t4#0"], "写给用户的话之外，收尾那句收进这一轮")
        let ends = built.rows(items: items, turns: turns, defaultAgent: "claude-code").map(\.id).filter { $0.hasPrefix("alert") || $0.hasPrefix("actions") }
        #expect(ends == ["alert:t3#0", "actions:t3", "alert:t4#0", "actions:t4"], "定时消息也一样：\(ends)")
        guard case .step(let line) = built.rows(items: items, turns: turns, defaultAgent: "claude-code")[0].content else { return #expect(Bool(false)) }
        #expect(line.what == "对话正文, Host 与对话协作 · 3 messages" && line.link == nil)
        built.toggled = ["t4"]
        #expect(built.rows(items: items, turns: turns, defaultAgent: "claude-code").map(\.id).contains("a4#0"), "点开那一轮还能看到")
        built.toggled = []
        built.openedSteps = ["exchanges:t1", "u2"]
        let open = built.rows(items: items, turns: turns, defaultAgent: "claude-code")
        #expect(Array(open.map(\.id).filter { !$0.hasPrefix("actions") }.prefix(8)) == ["exchanges:t1", "from:u1", "from:u2", "u2", "reply:t2", "a2#0", "from:u3", "alert:t3#0"])
        #expect(open[1].gap == .step, "每一轮的行紧挨着")
    }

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
        #expect(shown == ["from:u1", "u2", "header:t1", "a1#0", "alert:t1#0", "actions:t1"], "回答不收起，写给用户的话在后面，按钮跟着它：\(shown)")
        #expect(!shown.contains("replied:t1"))
        var goneOn = try turn("t1", position: 0, alert: "辛壬")
        goneOn.alertBefore = 2
        let passed = built.rows(items: ended, turns: ["t1": goneOn], defaultAgent: "claude-code").map(\.id)
        #expect(passed == ["from:u1", "alert:t1#0", "u2", "header:t1", "a1#0", "actions:t1"], "用户接着它说的，留在用户的消息上面：\(passed)")
        built.foldsExchanges = false
        let plain = built.rows(items: ended, turns: ["t1": goneOn], defaultAgent: "claude-code").map(\.id)
        #expect(plain.suffix(4) == ["header:t1", "alert:t1#0", "a1#0", "actions:t1"], "收起时用户的话在过程里，它在回答前面：\(plain)")
        built.toggled = ["t1"]
        let whole = built.rows(items: ended, turns: ["t1": goneOn], defaultAgent: "claude-code").map(\.id)
        #expect(whole.firstIndex(of: "alert:t1#0").map { whole[$0 + 1] } == "u2" && whole.filter { $0.hasPrefix("alert") }.count == 1, "\(whole)")
        built.toggled = []
        built.foldsExchanges = true
        built.openedSteps = ["u1"]
        let opened = built.rows(items: ended, turns: told, defaultAgent: "claude-code").map(\.id)
        #expect(opened.prefix(4).elementsEqual(["from:u1", "u1", "steps:c1", "u2"]) || opened.prefix(4).elementsEqual(["from:u1", "u1", "c1", "u2"]), "\(opened)")
        #expect(opened.contains("header:t1") && opened.contains("a1#0"))
        built.openedSteps = []
        let before = [item("u0", "user", turn: "t0", position: -2, ["text": "第一项", "from": role]), item("a0", "assistant", turn: "t0", position: -1, ["text": "收到"])]
        let run = built.rows(items: before + ended, turns: ["t0": try turn("t0", position: -1), "t1": try turn("t1", position: 0)], defaultAgent: "claude-code")
        #expect(run.map(\.id) == ["exchanges:t0", "u2", "header:t1", "a1#0", "actions:t1"], "\(run.map(\.id))")
        guard case .step(let line) = run[0].content else { return #expect(Bool(false)) }
        #expect(line.what == "Agent 接入 · 2 messages")
    }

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
        let opened = try laidOut(items, "running", opened: ["steps:s1"])
        #expect(Array(opened.map(\.id)[2...5]) == ["steps:s1", "s1", "c1", "f1"])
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
        let running = try laidOut(joined, "running")
        #expect(running.map(\.id) == ["u1", "header:t1", "steps:c1", "u2", "a1#0"])
        guard case .user(let first) = running[0].content, case .user(let joinedMessage) = running[3].content else { Issue.record("no messages"); return }
        #expect(!first.joined && joinedMessage.joined)
        let opened = try laidOut(joined, toggled: ["t1"])
        #expect(opened.map(\.id) == running.map(\.id))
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

    /// Extension confirmation (`host.ask({ title, confirm })`) sends the details in `description`;
    /// the card must surface that body directly without duplicating it in `why`.
    @Test func extensionConfirmPermissionShowsDescriptionAsBody() throws {
        let body = "将 MCP 服务“demo”登记到本机“借用的 Harness”：\n命令：npx -y @demo/mcp --api-key …\n环境变量：NODE_OPTIONS=--require /tmp/x.js、API_KEY=…"
        let req = item("r1", "request", turn: "t1", position: 1, [
            "request": "permission",
            "action": "tool",
            "tool": "登记借用主机的 MCP：demo",
            "description": .string(body),
            "input": [:],
            "canAllowForSession": false
        ])
        let card = builder().requestCard(req)
        guard case .permission(_, let shownBody, let why, _, _, _) = card.kind else {
            Issue.record("expected permission card")
            return
        }
        #expect(shownBody == body)
        #expect(why.isEmpty)
    }
}
