import Foundation
import OrZenKit

struct AgentEntry: Equatable {
    enum Source: Equatable {
        case conversation(String)
        case step(String)
        case aside(String)

        var key: String {
            switch self {
            case .conversation(let id): "c|\(id)"
            case .step(let id): "s|\(id)"
            case .aside(let id): "a|\(id)"
            }
        }
    }
    var source: Source
    var title: String
    var agent: String
    var model: String?
    var effort: String?
    var time: String
    var now: String
    var glyph: Glyph
    var branch: String?
    var face: PixelFace
    var seed: Double

    var id: String {
        switch source {
        case .conversation(let id), .step(let id), .aside(let id): id
        }
    }

    var key: String { source.key }
    var isAside: Bool { if case .aside = source { true } else { false } }

    var mood: PixelFace.Mood { PixelFace.Mood(glyph) }
    var isActive: Bool { glyph == .running || glyph == .awaiting || glyph == .needs }
}

/// A conversation's side questions and subagents, as the Mac's card and the phone's deck list them:
/// the side questions first, as the user cares most for them (2026-12-12), then the conversations
/// the Host started for it (delegated work, team members) and the agent's own subagents kept as
/// steps of it. Each group lists those at work first, newest started first, so they stay put while
/// they work; then the rest, the one active last first. `nodes` are what the Host told of the
/// subagent conversations (`delegate.tree`): what each last answered, its worktree.
@MainActor
enum Subagents {
    static func of(_ conversationId: String, on host: HostModel, nodes: [String: TaskNode])
        -> (entries: [AgentEntry], running: Int, children: Set<String>) {
        let family = host.conversations.values.filter { $0.parentId == conversationId && $0.deletedAt == nil }
        let children = family.filter { !$0.isAside }
        let model = host.open(conversationId)
        let parent = host.conversations[conversationId]
        let asides: [Ordered] = family.filter(\.isAside).map { aside in
            let runs = host.runsWith(aside)
            let entry = AgentEntry(source: .aside(aside.id), title: AsideQuestion.name(of: aside, about: parent), agent: aside.agent,
                                   model: runs.model, effort: runs.effort, time: TimeText.since(aside.activityAt),
                                   now: firstLine(aside.preview), glyph: SidebarModel.glyph(aside), branch: nil, face: PixelFace(0), seed: 0)
            return Ordered(entry: entry, started: aside.createdAt, active: aside.activityAt)
        }
        var subagents: [Ordered] = children.map { child in
            let node = nodes[child.id]
            let now = node.map { firstLine($0.result) }.flatMap { $0 == "(no answer)" ? nil : $0 } ?? ""
            let runs = host.runsWith(child)
            let entry = AgentEntry(source: .conversation(child.id), title: child.title, agent: child.agent, model: runs.model,
                                   effort: runs.effort, time: TimeText.since(child.activityAt), now: now,
                                   glyph: SidebarModel.glyph(child), branch: node?.worktree?.branch, face: PixelFace(0), seed: 0)
            return Ordered(entry: entry, started: child.createdAt, active: child.activityAt)
        }
        host.fetchAgents(of: model)
        let records = model.agents.values.filter { !$0.deleted }.sorted { $0.position < $1.position }
        var states: [String: JSONValue] = [:]
        for item in records {
            for (agent, state) in item.data["states"]?.object ?? [:] { states[agent] = state }
        }
        let steps = records.filter { isStep($0, in: model) }
        let lastSaid = model.agentsSaid
        let parentAgent = parent?.agent ?? ""
        subagents += steps.map { item in
            let state = item.data["receivers"]?.array?.first?.string.flatMap { states[$0] }
            var running = item.status == "running"
            var failed = item.status == "failed"
            switch state?["status"]?.string {
            case "running", "pendingInit": running = true
            case "completed", "shutdown", "interrupted": running = false
            case "errored", "notFound": running = false; failed = true
            default: break
            }
            let last = lastSaid[item.id]
            let said = last?.text
            // The model its messages came from; until it says something, the one it was asked to
            // use. Without one it may still follow its definition, so none is named.
            let asked = item.data["model"]?.string
            let modelName = last?.data["model"]?.string.flatMap { host.agent(parentAgent)?.modelName($0) }
                ?? (asked == "inherit" ? parent.flatMap { host.runsWith($0).model } : asked.flatMap { host.agent(parentAgent)?.modelName($0) })
            let output = state?["message"]?.string ?? said ?? TranscriptBuilder.report(item.data["output"]?.string ?? "")
            let progress = running ? item.data["progress"]?.string.map(firstLine) : nil
            let time = !running ? item.data["durationMs"]?.double.map { String(localized: "处理了 \(TimeText.duration(milliseconds: $0))") } : nil
            let entry = AgentEntry(source: .step(item.id), title: stepTitle(item), agent: parentAgent, model: modelName,
                                   effort: item.data["effort"]?.string.map(ComposerSettings.effortName),
                                   time: time ?? TimeText.since(item.createdAt), now: progress ?? (running && said == nil ? "" : firstLine(output)),
                                   glyph: running ? .running : failed ? .failed : .done, branch: nil, face: PixelFace(0), seed: 0)
            return Ordered(entry: entry, started: item.createdAt, active: item.completedAt ?? last?.createdAt ?? item.createdAt)
        }
        let faces = PixelFace.assign(subagents.sorted { $0.started < $1.started }.map(\.entry.id))
        let entries = asides.sorted(by: Ordered.precedes).map(\.entry) + subagents.sorted(by: Ordered.precedes).map { ordered in
            var entry = ordered.entry
            entry.face = faces[entry.id] ?? PixelFace(0)
            entry.seed = PixelFace.seed(entry.id)
            return entry
        }
        return (entries, entries.filter { $0.isActive && !$0.isAside }.count, Set(children.map(\.id)))
    }

    private struct Ordered {
        var entry: AgentEntry
        var started: String
        var active: String

        static func precedes(_ a: Ordered, _ b: Ordered) -> Bool {
            if a.entry.isActive != b.entry.isActive { return a.entry.isActive }
            let (x, y) = a.entry.isActive ? (a.started, b.started) : (a.active, b.active)
            return x != y ? x > y : a.started > b.started
        }
    }

    static func stepTitle(_ item: Item) -> String {
        if let name = item.data["taskName"]?.string, !name.isEmpty { return name.replacingOccurrences(of: "_", with: " ") }
        return firstLine(item.data["description"]?.string ?? item.data["prompt"]?.string ?? "")
    }

    static func hasSteps(in model: ConversationModel) -> Bool {
        model.agents.values.contains { !$0.deleted && isStep($0, in: model) } || model.records.outline.contains { ($0.agents ?? 0) > 0 }
    }

    private static func isStep(_ item: Item, in model: ConversationModel) -> Bool {
        item.kind == "subagent" && item.parentId == nil && TranscriptBuilder.startsSubagent(item)
            && !(item.turnId.flatMap { model.turns[$0] }?.isReverted ?? false)
    }

    private static func firstLine(_ text: String) -> String {
        let line = TranscriptBuilder.unmarked(text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", maxSplits: 1).first.map(String.init) ?? "")
        return line.count > 120 ? String(line.prefix(120)) + "…" : line
    }
}

extension HostModel {
    func runsWith(_ conversation: Conversation) -> (model: String?, effort: String?) {
        guard let agent = agent(conversation.agent) else { return (conversation.model, conversation.effort.map(ComposerSettings.effortName)) }
        let model = agent.model(conversation.model) ?? (conversation.model == nil ? agent.defaultModel : nil)
        let effort = conversation.effort ?? model?.defaultEffort
        return (agent.modelName(conversation.model) ?? model?.displayName, effort.map(ComposerSettings.effortName))
    }
}
