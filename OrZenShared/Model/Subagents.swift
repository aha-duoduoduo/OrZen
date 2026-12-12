import Foundation
import OrZenKit

/// One side question or subagent of the open conversation, as its list and its card show it.
struct AgentEntry: Equatable {
    enum Source: Equatable {
        /// A conversation the Host started for it (delegated work, a team member).
        case conversation(String)
        /// The agent's own subagent, kept as a step of this conversation.
        case step(String)
        /// A side question about it, a conversation of its own.
        case aside(String)

        /// Stable across refreshes, for lists and decks.
        var key: String {
            switch self {
            case .conversation(let id): "c|\(id)"
            case .step(let id): "s|\(id)"
            case .aside(let id): "a|\(id)"
            }
        }
    }
    var source: Source
    /// What its agent called it: the task title it was handed out with, Claude Code's short
    /// description, Codex's task name.
    var title: String
    /// The harness it runs on, and the model and effort it runs with, in words, when known.
    var agent: String
    var model: String?
    var effort: String?
    /// Since when it works, or how long it took.
    var time: String
    var now: String
    var glyph: Glyph
    var branch: String?
    /// Its face, its own in the conversation, and where in its beat it moves. A side question
    /// shows the side question's mark instead.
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
    /// Working, or waiting for an answer: stopping it means something.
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
        // Run on each streamed piece while the cards show: only the subagents' records are put in
        // order, and what each said last is found in one pass.
        let records = model.items.values.filter { $0.kind == "subagent" && !$0.deleted }.sorted { $0.position < $1.position }
        // What a Codex agent's later calls (waiting for it, writing to it) last reported about it.
        var states: [String: JSONValue] = [:]
        for item in records {
            for (agent, state) in item.data["states"]?.object ?? [:] { states[agent] = state }
        }
        let steps = records.filter { isStep($0, in: model) }
        let lastSaid = lastAnswers(of: Set(steps.map(\.id)), in: model)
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
            // What it last said itself; its tool result may only say that it started.
            let last = lastSaid[item.id]
            let said = last?.text
            // The model its messages came from; until it says something, the one it was asked to
            // use. Without one it may still follow its definition, so none is named.
            let asked = item.data["model"]?.string
            let modelName = last?.data["model"]?.string.flatMap { host.agent(parentAgent)?.modelName($0) }
                ?? (asked == "inherit" ? parent.flatMap { host.runsWith($0).model } : asked.flatMap { host.agent(parentAgent)?.modelName($0) })
            let output = state?["message"]?.string ?? said ?? TranscriptBuilder.report(item.data["output"]?.string ?? "")
            // While it works, the line Claude Code writes now and then on what it is doing.
            let progress = running ? item.data["progress"]?.string.map(firstLine) : nil
            // Done, how long it took; until then, when it started.
            let time = !running ? item.data["durationMs"]?.double.map { String(localized: "处理了 \(TimeText.duration(milliseconds: $0))") } : nil
            let entry = AgentEntry(source: .step(item.id), title: stepTitle(item), agent: parentAgent, model: modelName,
                                   effort: item.data["effort"]?.string.map(ComposerSettings.effortName),
                                   time: time ?? TimeText.since(item.createdAt), now: progress ?? (running && said == nil ? "" : firstLine(output)),
                                   glyph: running ? .running : failed ? .failed : .done, branch: nil, face: PixelFace(0), seed: 0)
            return Ordered(entry: entry, started: item.createdAt, active: item.completedAt ?? last?.createdAt ?? item.createdAt)
        }
        // Each its face by when it started, so a face stays the subagent's as the list reorders.
        let faces = PixelFace.assign(subagents.sorted { $0.started < $1.started }.map(\.entry.id))
        let entries = asides.sorted(by: Ordered.precedes).map(\.entry) + subagents.sorted(by: Ordered.precedes).map { ordered in
            var entry = ordered.entry
            entry.face = faces[entry.id] ?? PixelFace(0)
            entry.seed = PixelFace.seed(entry.id)
            return entry
        }
        return (entries, entries.filter { $0.isActive && !$0.isAside }.count, Set(children.map(\.id)))
    }

    /// An entry with the times it is listed by.
    private struct Ordered {
        var entry: AgentEntry
        var started: String
        var active: String

        /// Those at work first, newest started first; then the one active last first.
        static func precedes(_ a: Ordered, _ b: Ordered) -> Bool {
            if a.entry.isActive != b.entry.isActive { return a.entry.isActive }
            let (x, y) = a.entry.isActive ? (a.started, b.started) : (a.active, b.active)
            return x != y ? x > y : a.started > b.started
        }
    }

    /// The last answer each of these steps gave of its own.
    private static func lastAnswers(of steps: Set<String>, in model: ConversationModel) -> [String: Item] {
        var last: [String: Item] = [:]
        guard !steps.isEmpty else { return last }
        for item in model.items.values where item.kind == "assistant" && !item.deleted {
            guard let step = item.parentId, steps.contains(step) else { continue }
            if last[step].map({ $0.position < item.position }) ?? true { last[step] = item }
        }
        return last
    }

    /// An agent's own subagent's title: the task name Codex gave it, Claude Code's short
    /// description, or else the first line of its task.
    static func stepTitle(_ item: Item) -> String {
        if let name = item.data["taskName"]?.string, !name.isEmpty { return name.replacingOccurrences(of: "_", with: " ") }
        return firstLine(item.data["description"]?.string ?? item.data["prompt"]?.string ?? "")
    }

    /// Whether the agent ran subagents of its own in the conversation, done or not.
    static func hasSteps(in model: ConversationModel) -> Bool {
        model.items.values.contains { !$0.deleted && isStep($0, in: model) }
    }

    /// One of the agent's own subagents, as a step of the conversation. A rewound turn's subagents
    /// went with it: the turn is still there, folded, to look back at.
    private static func isStep(_ item: Item, in model: ConversationModel) -> Bool {
        item.kind == "subagent" && item.parentId == nil && TranscriptBuilder.startsSubagent(item)
            && !(item.turnId.flatMap { model.turns[$0] }?.isReverted ?? false)
    }

    /// The first line of what a subagent was asked or said, without its markdown marks.
    private static func firstLine(_ text: String) -> String {
        let line = TranscriptBuilder.unmarked(text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", maxSplits: 1).first.map(String.init) ?? "")
        return line.count > 120 ? String(line.prefix(120)) + "…" : line
    }
}

extension HostModel {
    /// The model and effort a subagent's conversation runs with, in words: its own choice, or the
    /// agent's default model and that model's default effort.
    func runsWith(_ conversation: Conversation) -> (model: String?, effort: String?) {
        guard let agent = agent(conversation.agent) else { return (conversation.model, conversation.effort.map(ComposerSettings.effortName)) }
        let model = agent.models.first { $0.id == conversation.model } ?? (conversation.model == nil ? agent.defaultModel : nil)
        let effort = conversation.effort ?? model?.defaultEffort
        return (agent.modelName(conversation.model) ?? model?.displayName, effort.map(ComposerSettings.effortName))
    }
}
