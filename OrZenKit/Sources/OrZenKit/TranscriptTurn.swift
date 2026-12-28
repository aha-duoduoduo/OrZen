import Foundation

extension TranscriptBuilder {
    struct TurnParts {
        let turn: Turn?
        let running: Bool
        let rest: [Item]
        let users: [Item]
        let started: Int
        let answer: Item?
        let pending: [Item]
        let waitingPlan: Item?
        let failures: [Item]
        let verdicts: [String: Item]
        let stopped: Bool
        let steps: [Item]
        let said: [Item]
        let joined: [Item]
        let workEnd: Int
        let hidden: Int
        let hidesStart: Bool
        let hidesEnd: Bool
        let omitted: OmittedWork

        init(_ group: [Item], turn: Turn?, builder: TranscriptBuilder, from: Int = .min, to: Int = .max) {
            let omitted = OmittedWork(parts: (group.first?.turnId).flatMap { builder.feed.layout.omitted[$0] }?.filter { $0.end > from && $0.start < to } ?? [])
            self.omitted = omitted
            hidesStart = omitted.hidesStart || (from > .min && omitted.parts.first.map { $0.start <= from } ?? false)
            hidesEnd = omitted.hidesEnd
            self.turn = turn
            let running = turn?.isRunning == true
            let rest = group.filter { $0.kind != "user" }
            let started = min(rest.first?.position ?? .max, omitted.started)
            let users = group.filter { $0.kind == "user" }
            self.running = running
            self.rest = rest
            self.started = started
            self.users = users

            // The answer is the last reply text, unless the agent kept working after it: what stays in
            // sight under the work once that folds. An empty reply says nothing and answers nothing, as
            // a question Codex asks without waiting is, its card saying it.
            var answerIndex = hidesEnd ? nil : rest.lastIndex {
                $0.kind == "assistant" && $0.data["phase"]?.string != "commentary" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            }
            if let index = answerIndex, running, rest[(index + 1)...].contains(where: builder.isStep) { answerIndex = nil }
            var answer = answerIndex.map { rest[$0] }

            pending = rest.filter { $0.kind == "request" && $0.status == "pending" }
            let waitingPlan = pending.first { $0.data["request"]?.string == "plan" }
            self.waitingPlan = waitingPlan
            failures = rest.filter { $0.kind == "error" }
            let ids = Set(rest.map(\.id))
            // How you answered a plan, or refused a call: said on that step's own line rather than on
            // a line of its own.
            var verdicts: [String: Item] = [:]
            var lastPlan: Item?
            for item in rest {
                if item.kind == "plan" { lastPlan = item }
                guard item.kind == "request", item.status == "answered" else { continue }
                if item.data["request"]?.string == "plan", let plan = lastPlan {
                    verdicts[plan.id] = item
                    lastPlan = nil
                } else if item.data["answer"]?["decision"]?.string == "deny", let call = item.data["toolItemId"]?.string, ids.contains(call) {
                    verdicts[call] = item
                }
            }
            self.verdicts = verdicts
            let judged = Set(verdicts.values.map(\.id))
            let asked = Set(pending.compactMap { $0.data["toolItemId"]?.string })
            stopped = ["interrupted", "cancelled"].contains(turn?.status) && failures.isEmpty
            var steps = rest.filter { item in
                item.kind != "assistant" && item.kind != "error" && !(item.kind == "request" && item.status == "pending")
                    && !(item.kind == "notice" && ["已停止", "Stopped"].contains(item.data["text"]?.string))
                    && !TranscriptBuilder.shownAsRequest.contains(item.data["tool"]?.string ?? "")
                    && !TranscriptBuilder.plumbing.contains(item.data["tool"]?.string ?? "")
                    && !(waitingPlan != nil && item.kind == "plan")
                    && !(item.kind == "reasoning" && item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    && !judged.contains(item.id)
                    && item.kind != "x.checkpoints.turn"
                    && !TranscriptBuilder.opensConversation(item)
                    && !builder.isAllowedCall(item, among: ids)
                    && !asked.contains(item.id)
            }
            let said = rest.filter { $0.kind == "assistant" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            if answer == nil, !running, !hidesEnd, let last = steps.last, last.kind == "notice", !last.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               said.last.map({ $0.position < last.position }) ?? true {
                answer = steps.removeLast()
            }
            self.answer = answer
            self.steps = steps
            self.said = said
            // Messages you sent while it worked are part of the work, folded with it, all of them in a
            // turn with no answer; one sent after the answer came too late for it and stays in sight.
            let joined = users.filter { $0.position > started }
            self.joined = joined
            let hiddenAnswer = running ? nil : omitted.answered
            let workEnd = answer?.position ?? hiddenAnswer ?? Int.max
            self.workEnd = workEnd
            hidden = steps.count + omitted.steps - (hiddenAnswer == nil ? 0 : 1) + said.filter { $0.id != answer?.id }.count + joined.filter { $0.position < workEnd }.count
        }
    }

    /// The line naming the agent and how long it worked, unless it says nothing the rows under it
    /// do not.
    func appendHeader(_ parts: TurnParts, turnId: String, agent: String, open: Bool,
                              previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        let turn = parts.turn
        let phase: TurnHeader.Phase
        switch turn?.status {
        case "running":
            let since = turn?.startedAt ?? turn?.createdAt
            if let asked = parts.pending.compactMap({ TimeText.date($0.createdAt) }).min() {
                let worked = TimeText.date(since).map { asked.timeIntervalSince($0) * 1000 - waited(parts.rest) }
                phase = .waiting(workedMs: worked.map { max(0, $0) })
            } else {
                phase = .running(since: since, waitedMs: waited(parts.rest))
            }
        case "queued": phase = .queued
        // Its notice says that it failed and why, once; the line above keeps to the work, as
        // a finished turn's does.
        case "failed": phase = parts.failures.isEmpty ? .failed : .done(durationMs: turn?.durationMs)
        default: phase = .done(durationMs: turn?.durationMs)
        }
        let model = modelName(turn?.model, agent)
        var header = TurnHeader(turnId: turnId, agent: agentName(agent), model: model, phase: phase, steps: parts.hidden, expanded: open)
        if let previous = previousAgent {
            header.showsAgent = previous.agent != agent || (model != nil && previous.model != nil && previous.model != model)
        }
        previousAgent = (agent, model ?? previousAgent?.model)
        var quiet = false
        if case .done = phase { quiet = parts.hidden == 0 && !header.showsAgent }
        if case .waiting = phase { quiet = parts.hidden == 0 && !header.showsAgent }
        if !quiet { push(&rows, TranscriptRow(id: "header:\(turnId)", gap: .turn, content: .header(header), turnId: turnId)) }
    }

    /// The work in sight, in the order it happened: what the agent said, as it said it; the steps
    /// between folded into a line; a message you sent while it worked where you sent it. A
    /// message after the last of the work came too late for it, and follows a stop.
    /// `upTo`: for the part of an exchange before a message the user typed into it, which the turn
    /// goes on from, where that message is.
    func appendWork(_ parts: TurnParts, turnId: String, children: [String: [Item]], answered: Notice? = nil, upTo: Int? = nil,
                            into rows: inout [TranscriptRow]) {
        let ends = upTo == nil
        let note = parts.answer.map { $0.kind == "assistant" ? [] : [$0] } ?? []
        let flow = (parts.said + parts.steps + parts.joined + note).sorted { $0.position < $1.position }
        let lastWork = parts.hidesEnd ? Int.max : flow.last { $0.kind != "user" }?.position ?? parts.started
        var batch: [Item] = []
        func flush(live: Bool) {
            appendSteps(batch, live: live, turnId: turnId, children: children, verdicts: parts.verdicts, into: &rows)
            batch = []
        }
        func blanks(before position: Int) {
            guard feed.hasSpace(inside: turnId, before: position) else { return }
            flush(live: false)
            for space in feed.take(inside: turnId, before: position) { appendSpace(space, into: &rows) }
        }
        for item in flow where !(ends && item.kind == "user" && item.position > lastWork) && !(!feed.isEmpty && feed.isOmitted(item)) {
            blanks(before: feed.position(item))
            if item.kind == "user" {
                flush(live: false)
                appendJoined(item, parts, turnId: turnId, into: &rows)
            } else if item.kind == "assistant" || item.id == parts.answer?.id {
                flush(live: false)
                if item.id == parts.answer?.id { appendAnswer(item, turnId: turnId, answered: answered, into: &rows) } else { appendText(item, turnId: turnId, into: &rows) }
                if item.id != parts.answer?.id, item.kind == "assistant", Self.mostlyEnglish(item.text),
                   let last = rows.indices.last(where: { index in
                       guard rows[index].id.hasPrefix(item.id + "#"), case .block(let block) = rows[index].content else { return false }
                       switch block {
                       case .paragraph, .heading, .quote, .list: return true
                       default: return false
                       }
                   }) {
                    rows[last].translate = RowTranslate(itemId: item.id, on: showingTranslation.contains(item.id) && translations[item.id] != nil,
                                                        waiting: translating.contains(item.id))
                }
            } else if standsAlone(item) {
                flush(live: false)
                appendStep(item, depth: 0, turnId: turnId, children: children, verdict: parts.verdicts[item.id], into: &rows)
            } else {
                batch.append(item)
            }
        }
        flush(live: parts.running && ends && !parts.hidesEnd)
        if let upTo { blanks(before: upTo) }
        guard ends, !parts.hidesEnd else { return }
        if parts.answer?.kind != "assistant" { appendAnswerLine(answered, turnId: turnId, into: &rows) }
        appendPlan(parts, turnId: turnId, into: &rows)
        appendStop(parts, turnId: turnId, into: &rows)
        for user in parts.joined where user.position > lastWork { appendJoined(user, parts, turnId: turnId, into: &rows) }
    }

    func appendJoined(_ user: Item, _ parts: TurnParts, turnId: String, into rows: inout [TranscriptRow]) {
        appendAlert(parts, before: user, turnId: turnId, into: &rows)
        appendUser(user, parts, turnId: turnId, into: &rows)
    }

    /// `alerted`: what the turn has to tell the user follows, and the answer's line goes under that.
    func appendAfterWork(_ parts: TurnParts, turnId: String, agent: String, children: [String: [Item]], alerted: Bool = false,
                         into rows: inout [TranscriptRow]) {
        var actions: AnswerActions?
        if !alerted, let answer = parts.answer, answer.kind == "assistant", !parts.running {
            let time = parts.turn?.imported == true ? parts.turn?.completedAt : answer.completedAt ?? parts.turn?.completedAt ?? answer.createdAt
            var found = AnswerActions(turnId: turnId, itemId: answer.id, time: time)
            found.translatable = Self.mostlyEnglish(answer.text)
            found.translated = showingTranslation.contains(answer.id) && translations[answer.id] != nil
            found.translating = translating.contains(answer.id)
            found.branching = branching.contains(turnId)
            actions = found
        }
        var changes: (summary: Summary, item: Item)?
        for summary in summaries(parts.rest, omitted: parts.omitted) {
            if actions != nil, summary.icon != .agents, let key = summary.key, let item = parts.rest.first(where: { $0.id == key }), item.kind == "x.checkpoints.turn" {
                changes = (summary, item)
                continue
            }
            push(&rows, TranscriptRow(id: "summary:\(turnId):\(summary.icon == .agents ? "agents" : "files")", gap: .item, content: .summary(summary), turnId: turnId))
            guard summary.opened, let key = summary.key, let item = parts.rest.first(where: { $0.id == key }) else { continue }
            if item.kind == "x.checkpoints.turn" {
                appendFiles(item, turnId: turnId, into: &rows)
            } else {
                for (index, detail) in details(item).before.enumerated() {
                    push(&rows, TranscriptRow(id: "\(key)#detail\(index)", gap: .step, content: .detail(detail), turnId: turnId))
                }
            }
        }
        for item in parts.rest where Self.opensConversation(item) && !Self.answered(item) {
            appendStep(item, depth: 0, turnId: turnId, children: children, into: &rows)
        }
        if var actions {
            actions.files = changes?.summary
            push(&rows, TranscriptRow(id: "actions:\(turnId)", gap: .item, content: .actions(actions), turnId: turnId))
            if let changes, changes.summary.opened { appendFiles(changes.item, turnId: turnId, into: &rows) }
        }
        let model = parts.turn?.model.map { modelName($0, agent) ?? $0 }
        for failure in parts.failures {
            push(&rows, TranscriptRow(id: failure.id, gap: .item, content: .notice(notice(failure, model: model)), turnId: turnId))
        }
    }

    func appendFiles(_ item: Item, turnId: String, into rows: inout [TranscriptRow]) {
        let files = item.data["files"]?.array ?? []
        let all = openedSteps.contains(item.id + "#all")
        let shown = all || files.count <= 9 ? files : Array(files.prefix(8))
        for (index, file) in shown.enumerated() {
            let filePath = file["path"]?.string ?? ""
            let icon: StepIcon = switch file["status"]?.string?.prefix(1) {
            case "A": .create
            case "D": .delete
            default: .file
            }
            var line = Step(glyph: .dot, icon: icon, what: Self.name(filePath))
            line.note = (path(filePath) as NSString).deletingLastPathComponent
            line.added = file["added"]?.int ?? 0
            line.removed = file["removed"]?.int ?? 0
            line.diffTurn = item.turnId
            line.diffPath = filePath
            push(&rows, TranscriptRow(id: "\(item.id)#file\(index)", gap: .step, content: .step(line), turnId: turnId))
        }
        if shown.count < files.count {
            var more = Step(glyph: .dot, icon: .files, what: String(localized: "另外 \(files.count - shown.count) 个", bundle: .module))
            more.opens = true
            more.key = item.id + "#all"
            push(&rows, TranscriptRow(id: "\(item.id)#more", gap: .step, content: .step(more), turnId: turnId))
        }
    }

    func appendUser(_ user: Item, _ parts: TurnParts, turnId: String, under group: String? = nil, last: Bool = true,
                            into rows: inout [TranscriptRow]) {
        guard Self.shows(user) else { return }
        var message = UserMessage(text: user.text, attachments: AttachmentRef.list(user.data["attachments"]), queued: parts.turn?.isQueued == true,
                                  joined: user.position > parts.started)
        if !message.joined, parts.turn?.isReverted != true, let edited = edited[turnId] {
            (message.text, message.attachments, message.going) = (edited.text, edited.attachments, edited.going)
        }
        if let group {
            message.relayed = true
            message.folds = group
            message.foldMark = last
        } else if let source = RelaySource.of(user, turn: parts.turn, senders: senders) {
            message.relayed = true
            var line = Step(glyph: .dot, verb: String(localized: "来自", bundle: .module), what: source.name, monospace: false, after: "")
            line.link = source.conversation
            line.linkMachine = source.machine
            line.opens = true
            line.key = user.id
            line.opened = opensAll || openedSteps.contains(user.id)
            push(&rows, TranscriptRow(id: "from:\(user.id)", gap: .exchange, content: .step(line), turnId: turnId))
            guard line.opened else { return }
        }
        push(&rows, TranscriptRow(id: user.id, gap: .exchange, content: .user(message), turnId: turnId))
    }

    /// Messages waiting for the running turn, at the foot, faded. Before it starts a queued turn has
    /// no message of its own: its input is the message, and its sender says whose. One you did not
    /// type is its line, opening to it as a started one does, and cannot be taken back.
    func appendQueued(_ turns: [String: Turn], into rows: inout [TranscriptRow]) {
        for turn in Turn.waiting(turns.values, held: queueHeld) {
            var message = UserMessage(text: turn.inputText, attachments: turn.inputAttachments, queued: true)
            let id = "queued:\(turn.id)"
            if let source = RelaySource.of(from: turn.from, turn: turn, senders: senders) {
                message.relayed = true
                var line = Step(glyph: .dot, verb: String(localized: "来自", bundle: .module), what: source.name, monospace: false, after: "")
                line.link = source.conversation
                line.linkMachine = source.machine
                line.opens = true
                line.key = id
                line.opened = opensAll || openedSteps.contains(id)
                var row = TranscriptRow(id: "from:\(id)", gap: .exchange, content: .step(line), turnId: turn.id)
                row.faded = true
                push(&rows, row)
                guard line.opened else { continue }
            } else if !showsQueued {
                continue
            }
            push(&rows, TranscriptRow(id: id, gap: .exchange, content: .user(message), turnId: turn.id))
        }
    }

    func appendText(_ item: Item, turnId: String, into rows: inout [TranscriptRow]) {
        let kept = MediaRef.kept(item.data["media"])
        var item = item
        if showingTranslation.contains(item.id), let text = translations[item.id], case .object(var data) = item.data {
            data["text"] = .string(text)
            item.data = .object(data)
        }
        for (index, block) in markdown(item).enumerated() {
            push(&rows, TranscriptRow(id: "\(item.id)#\(index)", gap: .item, content: .block(block.holding(kept, shownBy: item.id)), turnId: turnId))
        }
    }

    func appendPlan(_ parts: TurnParts, turnId: String, into rows: inout [TranscriptRow]) {
        guard let waitingPlan = parts.waitingPlan else { return }
        var plan = waitingPlan
        plan.id = waitingPlan.id + "#plan"
        plan.data = .object(["text": .string(waitingPlan.data["plan"]?.string ?? "")])
        for (index, block) in markdown(plan).enumerated() {
            push(&rows, TranscriptRow(id: "\(plan.id)\(index)", gap: .item, content: .block(block), turnId: turnId))
        }
    }

    func appendStop(_ parts: TurnParts, turnId: String, into rows: inout [TranscriptRow]) {
        guard parts.stopped else { return }
        push(&rows, TranscriptRow(id: "stopped:\(turnId)", gap: .item,
                                  content: .notice(Notice(tone: .info, text: String(localized: "已停止", bundle: .module), detail: nil)), turnId: turnId))
    }
}
