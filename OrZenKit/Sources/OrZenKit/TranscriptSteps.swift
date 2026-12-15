import Foundation

/// A turn's steps, one line each or a line for several, with what each did; and the words of
/// lines and paths, shortened.
extension TranscriptBuilder {
    /// Steps that keep a line of their own between the others: a subagent's work, a plan, the
    /// context compacted, a question you answered, the agent's notes, and what extensions add.
    func standsAlone(_ item: Item) -> Bool {
        Self.startsSubagent(item) || ["plan", "compaction", "notice"].contains(item.kind) || item.kind.hasPrefix("x.")
            || (item.kind == "request" && (item.data["request"]?.string == "question" || item.data["choices"] != nil))
    }

    /// The steps between what the agent said, on one line: a lone step as itself; several by what
    /// they did, or, while the turn is busy with them, by what it does now. Opened, each follows.
    func appendSteps(_ batch: [Item], live: Bool, turnId: String, children: [String: [Item]], verdicts: [String: Item],
                             into rows: inout [TranscriptRow]) {
        guard let first = batch.first else { return }
        // Named by its first step, so the line keeps its place as steps join it.
        let key = "steps:\(first.id)"
        guard batch.count > 1 else {
            return appendStep(first, depth: 0, turnId: turnId, children: children, verdict: verdicts[first.id], rowId: key, into: &rows)
        }
        let now = batch.last { $0.kind != "request" } ?? batch[batch.count - 1]
        var line = live ? decorated(now, verdict: verdicts[now.id]) : summary(of: batch)
        line.opens = true
        line.opened = opensAll || openedSteps.contains(key)
        line.key = key
        line.members = batch.map(\.id)
        push(&rows, TranscriptRow(id: key, gap: .step, content: .step(line), turnId: turnId))
        guard line.opened else { return }
        for item in batch { appendStep(item, depth: 0, turnId: turnId, children: children, verdict: verdicts[item.id], into: &rows) }
    }

    func isStep(_ item: Item) -> Bool { Self.processKinds.contains(item.kind) || item.kind.hasPrefix("x.") }

    /// How long the turn stood waiting for answers, overlaps once, as the Host leaves it out of
    /// the turn's time.
    func waited(_ items: [Item]) -> Double {
        let spans = items.filter { $0.kind == "request" }.compactMap { item -> (Date, Date)? in
            guard let from = TimeText.date(item.createdAt), let to = TimeText.date(item.completedAt), to > from else { return nil }
            return (from, to)
        }.sorted { $0.0 < $1.0 }
        var total: TimeInterval = 0
        var reach = Date.distantPast
        for (from, to) in spans {
            let start = max(from, reach)
            if to > start { total += to.timeIntervalSince(start) }
            reach = max(reach, to)
        }
        return total * 1000
    }

    /// Codex's collaboration calls that do not start an agent, and how a step names them.
    static let agentCalls: [String: String] = [
        "wait": String(localized: "等待子代理", bundle: .module), "sendInput": String(localized: "给子代理发消息", bundle: .module), "sendMessage": String(localized: "给子代理发消息", bundle: .module), "followupTask": String(localized: "给子代理追加任务", bundle: .module),
        "resumeAgent": String(localized: "恢复子代理", bundle: .module), "closeAgent": String(localized: "关闭子代理", bundle: .module), "interruptAgent": String(localized: "打断子代理", bundle: .module), "listAgents": String(localized: "查看子代理", bundle: .module)
    ]

    /// An item that starts a subagent: Claude Code's task, Codex's `spawnAgent`, a delegated task.
    public static func startsSubagent(_ item: Item) -> Bool {
        if item.kind == "x.delegate.task" { return true }
        return item.kind == "subagent" && agentCalls[item.data["tool"]?.string ?? ""] == nil
    }

    /// An extension's item that opens another conversation when clicked.
    static func opensConversation(_ item: Item) -> Bool { item.data["display"]?["conversation"]?.string != nil }

    /// A message sent to another conversation whose answer came back here as a message.
    static func answered(_ item: Item) -> Bool {
        item.kind == "x.relay.sent" && item.status == "completed" && item.data["awaiting"]?.bool == true
    }

    /// A permission you gave for a call the turn shows anyway: the call's own step says it ran.
    func isAllowedCall(_ item: Item, among ids: Set<String>) -> Bool {
        guard item.kind == "request", item.status == "answered", let call = item.data["toolItemId"]?.string, ids.contains(call) else { return false }
        let decision = item.data["answer"]?["decision"]?.string
        return decision == "allow" || decision == "allowForSession"
    }

    /// A step's line, with how you answered it when you did: a plan sent back, a call refused.
    func decorated(_ item: Item, verdict: Item?) -> Step {
        var line = step(item)
        guard let verdict else { return line }
        let reply = verdict.data["answer"]?["message"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let plan = item.kind == "plan"
        if verdict.data["answer"]?["decision"]?.string == "deny" {
            line.after = reply.isEmpty ? (plan ? String(localized: "已退回", bundle: .module) : String(localized: "已拒绝", bundle: .module)) : reply
            line.answered = !reply.isEmpty
            // A refused edit changed nothing.
            line.added = 0
            line.removed = 0
        } else {
            line.after = String(localized: "已批准", bundle: .module)
        }
        return line
    }

    /// A step, and when it is open what it did; a subagent's own steps follow its task, one level
    /// in. `rowId`: the line of steps it is alone on.
    func appendStep(_ item: Item, depth: Int, turnId: String?, children: [String: [Item]], verdict: Item? = nil,
                            rowId: String? = nil, into rows: inout [TranscriptRow]) {
        var line = decorated(item, verdict: verdict)
        let inner = (children[item.id] ?? []).filter { !Self.shownAsRequest.contains($0.data["tool"]?.string ?? "") }
        let (before, after) = details(item)
        line.depth = depth
        line.opens = !before.isEmpty || !after.isEmpty || !inner.isEmpty || item.inner == true
        line.opensWhenCut = inner.isEmpty && item.inner != true && fitsItsLine(item)
        line.opened = line.opens && openedSteps.contains(item.id)
        if rowId != nil { line.key = item.id }
        push(&rows, TranscriptRow(id: rowId ?? item.id, gap: .step, content: .step(line), turnId: turnId))
        guard line.opened else { return }
        func add(_ details: [StepDetail], from start: Int) {
            for (index, detail) in details.enumerated() {
                var detail = detail
                detail.depth = depth
                push(&rows, TranscriptRow(id: "\(item.id)#detail\(start + index)", gap: .step, content: .detail(detail), turnId: turnId))
            }
        }
        add(before, from: 0)
        for child in inner { appendStep(child, depth: depth + 1, turnId: turnId, children: children, into: &rows) }
        add(after, from: before.count)
    }

    // MARK: - Text

    /// Words mostly in English, outside code: worth putting into Chinese.
    public static func mostlyEnglish(_ text: String) -> Bool {
        var latin = 0, han = 0
        for scalar in withoutCode(text) {
            if ("a"..."z").contains(scalar) || ("A"..."Z").contains(scalar) { latin += 1 }
            else if (0x4E00...0x9FFF).contains(scalar.value) || (0x3400...0x4DBF).contains(scalar.value) { han += 1 }
        }
        return latin >= 24 && han * 8 < latin
    }

    /// The text without fenced code, then without code in backticks on one line: what the patterns
    /// ```[\s\S]*?``` and `[^`\n]*` remove, scanned by hand. Every build asks this of every answer,
    /// and Swift Regex took 27 times as long (0.4 ms for 2,000 characters, 2026-12-04), a sixth of
    /// each build of a 500-turn conversation.
    static func withoutCode(_ text: String) -> [Unicode.Scalar] {
        let tick: Unicode.Scalar = "`", newline: Unicode.Scalar = "\n"
        let source = Array(text.unicodeScalars)
        func fence(at index: Int) -> Bool {
            index + 2 < source.count && source[index] == tick && source[index + 1] == tick && source[index + 2] == tick
        }
        var prose: [Unicode.Scalar] = []
        prose.reserveCapacity(source.count)
        // Once a fence has no close after it, none after it has.
        var index = 0, closes = true
        while index < source.count {
            if closes, fence(at: index) {
                if let close = (index + 3..<max(index + 3, source.count)).first(where: fence(at:)) {
                    index = close + 3
                    continue
                }
                closes = false
            }
            prose.append(source[index])
            index += 1
        }
        var kept: [Unicode.Scalar] = []
        kept.reserveCapacity(prose.count)
        index = 0
        while index < prose.count {
            if prose[index] == tick {
                var end = index + 1
                while end < prose.count, prose[end] != tick, prose[end] != newline { end += 1 }
                if end < prose.count, prose[end] == tick {
                    index = end + 1
                    continue
                }
            }
            kept.append(prose[index])
            index += 1
        }
        return kept
    }

    /// The first line of markdown, without its marks.
    func plainLine(_ text: String) -> String { Self.unmarked(firstLine(text)) }

    /// A line of markdown without its marks: a heading's #, a quote's >, a list's bullet, bold and
    /// code.
    public static func unmarked(_ line: String) -> String {
        var text = line.trimmingCharacters(in: .whitespaces)
        while let first = text.first, "#>".contains(first) { text.removeFirst() }
        text = text.trimmingCharacters(in: .whitespaces)
        if text.hasPrefix("- ") || text.hasPrefix("* ") || text.hasPrefix("+ ") { text.removeFirst(2) }
        for mark in ["**", "__", "`"] { text = text.replacingOccurrences(of: mark, with: "") }
        return text.trimmingCharacters(in: .whitespaces)
    }

    func firstLine(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let line = trimmed.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? trimmed
        return line.count > 160 ? String(line.prefix(160)) + "…" : line
    }

    /// A command with the paths in it shortened as `path` does: the conversation's folder left
    /// out, a home folder as `~`.
    func shortPaths(_ command: String) -> String {
        var text = command
        if !cwd.isEmpty { text = text.replacingOccurrences(of: cwd + "/", with: "") }
        // Looked for first: a turn's lines are worded again at each step of it, and matching the
        // pattern took most of that (2026-12-14).
        guard text.contains("/Users/") || text.contains("/home/") || text.contains("/root/") else { return text }
        return text.replacing(/(^|[\s"'=(:])(?:\/Users\/(?!Shared\/)[^\/\s"']+|\/home\/[^\/\s"']+|\/root)\//) { "\($0.output.1)~/" }
    }

    /// A path relative to the conversation's folder, or under `~`. A home folder is told by its
    /// place, `/Users/<name>` on a Mac and `/home/<name>` or `/root` elsewhere: the conversation's
    /// machine may be another than this device, and its Host does not say where its home is.
    public func path(_ value: String) -> String {
        if !cwd.isEmpty, value.hasPrefix(cwd + "/") { return String(value.dropFirst(cwd.count + 1)) }
        if let home = value.prefixMatch(of: /(?:\/Users\/(?!Shared\/)[^\/]+|\/home\/[^\/]+|\/root)\//) { return "~/" + value[home.range.upperBound...] }
        return value
    }
}
