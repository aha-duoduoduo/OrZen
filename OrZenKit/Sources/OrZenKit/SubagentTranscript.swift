import Foundation

/// An agent's own subagent (a step of its conversation, as Claude Code's are) read as a
/// conversation of its own: the task it was given as the message, then its steps and what it
/// said, in one turn that runs while it does.
public enum SubagentTranscript {
    /// Its records, taken from the conversation's; nil when the step is not among them.
    public static func records(of stepId: String, items: [String: Item], turns: [String: Turn]) -> (items: [Item], turns: [Turn])? {
        guard let step = items[stepId], !step.deleted else { return nil }
        let turnId = "\(stepId):turn"
        var under: [String: [Item]] = [:]
        for item in items.values where !item.deleted {
            if let parent = item.parentId { under[parent, default: []].append(item) }
        }
        let task = Item(id: "\(stepId):task", conversationId: step.conversationId, turnId: turnId, position: step.position,
                        kind: "user", status: "completed", data: ["text": .string(step.data["prompt"]?.string ?? step.data["description"]?.string ?? "")],
                        createdAt: step.createdAt, seq: step.seq)
        // Its own steps stand at the top; what is under them stays there.
        var records = [task]
        var next = (under[stepId] ?? []).map { item -> Item in
            var own = item
            own.parentId = nil
            return own
        }
        while !next.isEmpty {
            let item = next.removeFirst()
            var kept = item
            kept.turnId = turnId
            records.append(kept)
            next += under[item.id] ?? []
        }
        // What it handed back, when none of its own messages says it.
        let report = TranscriptBuilder.report(step.data["output"]?.string ?? "")
        if !report.isEmpty, !records.contains(where: { $0.kind == "assistant" && $0.parentId == nil }) {
            records.append(Item(id: "\(stepId):report", conversationId: step.conversationId, turnId: turnId,
                                position: (records.map(\.position).max() ?? step.position) + 1, kind: "assistant", status: "completed",
                                data: ["text": .string(report)], createdAt: step.completedAt ?? step.createdAt, seq: step.seq))
        }
        let ran = step.turnId.flatMap { turns[$0] }
        let turn = Turn(id: turnId, conversationId: step.conversationId, position: ran?.position ?? 0, status: step.status,
                        agent: ran?.agent, model: step.data["model"]?.string.flatMap { $0 == "inherit" ? nil : $0 } ?? ran?.model,
                        durationMs: step.data["durationMs"]?.double, createdAt: step.createdAt, startedAt: step.createdAt,
                        completedAt: step.completedAt, userItemId: task.id, seq: step.seq)
        return (records.sorted { $0.position < $1.position }, [turn])
    }
}
