import Foundation
import Testing
@testable import OrZenKit

struct ProtocolFixtureTests {
    static let fixtures = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("Host/protocol/fixtures")

    func load<T: Decodable>(_ name: String, as type: T.Type = T.self) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(contentsOf: Self.fixtures.appendingPathComponent(name)))
    }

    @Test func hello() throws {
        let hello: HelloResult = try load("hello.result.json")
        #expect(hello.host.protocol == 1)
        #expect(hello.methods.contains("message.send"))
    }

    @Test func agents() throws {
        let list: AgentsList = try load("agents.list.result.json")
        #expect(list.agents.first?.models.first?.efforts == ["low", "high"])
        #expect(list.agents.first?.permissionModes.first?.name == "默认")
    }

    @Test func listsSentOnlyAsTheyChange() throws {
        let older: Tagged<AgentsList> = try load("agents.list.result.json")
        #expect(older.tag == nil && older.result?.agents.isEmpty == false)
        let tagged = try JSONDecoder().decode(Tagged<ArchivedPage>.self, from: Data(#"{"conversations": [], "hasMore": false, "tag": "a"}"#.utf8))
        #expect(tagged.tag == "a" && tagged.result?.conversations.isEmpty == true)
        let same = try JSONDecoder().decode(Tagged<ArchivedPage>.self, from: Data(#"{"tag": "a", "unchanged": true}"#.utf8))
        #expect(same.tag == "a" && same.result == nil)
    }

    @Test func settingsAndSubagents() throws {
        let list: ExtensionsList = try load("extensions.list.result.json")
        #expect(list.extensions.contains { $0.name == "automation" && $0.settings.first?.type == "boolean" })
        let usage: UsageSummary = try load("usage.summary.result.json")
        #expect(usage.totals.turns == 1 && usage.models.first?.model == "small")
        #expect(usage.days?.first?.date == "2026-01-01" && usage.peakDay?.tokens == 15 && usage.totals.requests == 1)
        let tree: [TaskNode] = try load("delegate.tree.result.json")
        #expect(tree.first?.role == "subagent" && tree.first?.status == .running)
    }

    @Test func team() throws {
        let board: TeamBoard = try load("relay.team.result.json")
        #expect(board.tasks.first?.title == "审一下报告" && board.tasks.first?.release == "1.0" && board.tasks.first?.assignee == nil)
        #expect(board.release == nil && board.coordinatorName == "2026-01-01-0000abcd 协调")
        let archived: ArchivedPage = try load("conversation.archived.result.json")
        #expect(archived.conversations.first?.role == "写报告" && archived.conversations.first?.isCoordinator == true)
    }

    @Test func watchCoversEveryItemKind() throws {
        let watch: WatchResult = try load("conversation.watch.result.json")
        #expect(watch.mode == "window")
        let kinds = Set(watch.items.map(\.kind))
        for kind in ["user", "reasoning", "plan", "todo", "search", "command", "request", "file_change", "web", "subagent", "assistant", "tool", "compaction", "error"] {
            #expect(kinds.contains(kind), "missing \(kind)")
        }
        #expect(watch.items.contains { $0.truncated?.isEmpty == false })
        #expect(!watch.turns.isEmpty)
    }

    @Test func pushes() throws {
        let changes: ChangeSet = try load("push.changes.json")
        #expect(changes.conversations.first?.title == "把日志整理一下")
        #expect(changes.turns.first?.failure?.class == "usage_limit")
        let delta: Delta = try load("push.delta.json")
        #expect(delta.offset == 0)
    }

    @Test func results() throws {
        let sent: SendResult = try load("message.send.result.json")
        #expect(sent.turnId == "id-3")
        let limits: LimitsResult = try load("limits.get.result.json")
        #expect(limits.agents.first?.limits?.windows?.first?.usedPercent == 42)
        let full: ItemResult = try load("item.get.result.json")
        #expect(full.item.data["output"]?.string?.isEmpty == false)
    }

    @Test func methodResults() throws {
        let diff: DiffResult = try load("checkpoints.diff.result.json")
        #expect(diff.patch.contains("+# 报告"))
        let archived: ArchivedPage = try load("conversation.archived.result.json")
        #expect(archived.conversations.first?.archivedAt != nil)
        let shared: SharedPreferences = try load("preferences.get.result.json")
        #expect(shared.projectNames.isEmpty)
        #expect(shared.newConversation == NewConversationDefaults(agent: "claude"))
        let before = NewConversationDefaults(agent: "pi", agents: ["pi": .init(model: "newapi/glm"), "codex": .init(effort: "high")])
        let after = NewConversationDefaults(agent: "pi", agents: ["pi": .init(model: "newapi/glm", effort: "low"), "codex": .init()])
        #expect(after.changes(from: before) == [.set(["agents", "codex", "effort"], nil), .set(["agents", "pi", "effort"], "low")])
        #expect(PreferenceChange.set(["projectNames", "/a"], "A").params == ["path": .array([.string("projectNames"), .string("/a")]), "value": .string("A")])
        let commands: CommandsResult = try load("agents.commands.result.json")
        #expect(commands.commands.isEmpty)
        let secret = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"
        let tunnel = "tailcat://tunnel/" + String(repeating: "tcpGFwWCD4QkvT8s", count: 16)
        let invitation = Invitation(routes: ["ws://mac.local:8765", tunnel], secret: secret)
        let link = try #require(invitation.link(scheme: "orzen")).absoluteString
        #expect(Invitation.parse(link, scheme: "orzen") == invitation)
        #expect(Invitation.parse(link, scheme: "orzen-me") == nil)
        #expect(Invitation.parse("orzen://join?s=\(secret)", scheme: "orzen") == nil)
        #expect(link.count < 60 + secret.count + invitation.routes.joined().count)
    }

    @Test func invitationsSealedElsewhereOpen() throws {
        let secret = try #require(InviteSeal.data(base64url: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"))
        #expect(InviteSeal.id(secret) == "wc5t9ojmq44OlATutp0wJ1lTQ12x9r1WAq8bhereCMw")
        let opened = try InviteSeal.open("CQkJCQkJCQkJCQkJb7Lmw4a4QZJNexyPpx1auGUBLvOePzPBLvWK_cU", secret: secret)
        #expect(String(decoding: opened, as: UTF8.self) == #"{"owner":"x"}"#)
        let sealed = try InviteSeal.seal(Data("again".utf8), secret: secret)
        #expect(try InviteSeal.open(sealed, secret: secret) == Data("again".utf8))
        #expect(throws: (any Error).self) { try InviteSeal.open(sealed, secret: Data(repeating: 1, count: 32)) }
    }

    /// An extension's pushes reach the app by name and event; a call that failed, by its code.
    @Test func extensionPushesAndErrors() throws {
        for (name, event) in [("push.extension.json", "progress"), ("push.notification.json", "notification")] {
            guard case .pushed(let pushed) = Incoming.parse(try Data(contentsOf: Self.fixtures.appendingPathComponent(name))) else {
                Issue.record("\(name) not read as a push")
                continue
            }
            #expect(pushed.name == "probe" && pushed.event == event && pushed.data != nil)
        }
        guard case .object(var reply) = try load("error.json", as: JSONValue.self) else { Issue.record("not an object"); return }
        reply["id"] = 7
        guard case .error(7, let error) = Incoming.parse(try JSONEncoder().encode(JSONValue.object(reply))) else { Issue.record("not an error"); return }
        #expect(error.code == "not_found" && !error.message.isEmpty)
    }

    @Test func extensionItems() throws {
        let builder = TranscriptBuilder(cwd: "/work", agentName: { $0 }, modelName: { model, _ in model }, toggled: [],
                                        markdown: { MarkdownBlocks.parse($0.text) })
        let changes: Item = try load("item.x.checkpoints.turn.json")
        let summary = builder.rows(items: [changes], turns: [:], defaultAgent: "codex").compactMap { row -> Summary? in
            if case .summary(let summary) = row.content { summary } else { nil }
        }.first
        #expect(summary?.icon == .file && summary?.key != nil && summary?.added == 1 && summary?.removed == 0)
        let task: Item = try load("item.x.delegate.task.json")
        #expect(TranscriptBuilder.startsSubagent(task))
        let notice = builder.rows(items: [task], turns: [:], defaultAgent: "codex").compactMap { row -> Notice? in
            if case .notice(let notice) = row.content { notice } else { nil }
        }.first
        #expect(notice?.text == "子代理：检查错别字" && notice?.detail == "claude")
    }

    @Test func modelNamesMatchResolvedIds() throws {
        let agent = try JSONDecoder().decode(AgentInfo.self, from: Data(#"{"id":"claude-code","name":"Claude Code","available":true,"models":[{"id":"default","name":"Default (recommended)","runs":"opus"},{"id":"haiku","name":"Haiku 5.5"},{"id":"opus","name":"Opus 5.5"}],"permissionModes":[]}"#.utf8))
        #expect(agent.models.first?.runs.flatMap(agent.modelName) == "Opus 5.5")
        #expect(agent.modelName("haiku") == "Haiku 5.5")
        #expect(agent.modelName("claude-haiku-5-5") == "Haiku 5.5")
        #expect(agent.modelName("claude-opus-4-8") == "claude-opus-4-8")
        #expect(agent.listedName("claude-opus-4-8") == nil)
    }
}
