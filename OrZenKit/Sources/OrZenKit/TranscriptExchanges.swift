import Foundation

/// The turns other conversations started, in a coordinator: folded into the line of their message,
/// one after another into one line, opened to theirs; the part the user typed into; what such a
/// turn told the user; and the lines saying where relayed messages came from.
extension TranscriptBuilder {
    /// In a coordinator's exchange, the first message the user typed into it while it ran: from
    /// there the turn is the user's.
    func typed(in group: [Item], turn: Turn?) -> Item? {
        guard foldsExchanges, turn?.isExchange == true, !(turn?.isReverted ?? false) else { return nil }
        return group.first { $0.kind == "user" && Self.shows($0) && RelaySource.of($0, turn: turn, senders: senders) == nil }
    }

    /// An exchange the user typed into while it ran: what came before, the other conversation's,
    /// folded into its line as an exchange is; from the user's message on, `appendReplied`.
    func appendSplit(_ group: [Item], at typed: Item, turnId: String, turn: Turn?, defaultAgent: String, children: [String: [Item]],
                             previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        let head = TurnParts(group.filter { $0.position < typed.position }, turn: turn, builder: self, to: typed.position)
        appendLeading(head, turnId: turnId, into: &rows)
        if exchangeSource(head)?.opened == true { appendWork(head, turnId: turnId, children: children, upTo: typed.position, into: &rows) }
        appendReplied(group, at: typed, turnId: turnId, turn: turn, defaultAgent: defaultAgent, children: children, previousAgent: &previousAgent, into: &rows)
    }

    /// An exchange from the message the user typed into it: from there the turn is the user's, laid
    /// out as one they started, its answer in sight (the other conversation gets it too); how it
    /// went wrong and what it told the user after it.
    func appendReplied(_ group: [Item], at typed: Item, turnId: String, turn: Turn?, defaultAgent: String, children: [String: [Item]],
                               previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        let whole = TurnParts(group, turn: turn, builder: self)
        // Blanks in what came before it, folded.
        _ = feed.take(inside: turnId, before: typed.position)
        let after = group.filter { $0.position >= typed.position }
        appendItems(after.filter { $0.kind != "error" }, turnId: turnId, turn: turn, defaultAgent: defaultAgent, children: children, from: typed.position,
                    previousAgent: &previousAgent, into: &rows)
        guard !whole.hidesEnd else { return }
        let model = turn?.model.map { modelName($0, turn?.agent ?? defaultAgent) ?? $0 }
        for failure in whole.failures {
            push(&rows, TranscriptRow(id: failure.id, gap: .item, content: .notice(notice(failure, model: model)), turnId: turnId))
        }
        appendAlert(whole, turnId: turnId, into: &rows)
    }

    /// The turns from here on folded into their lines (`foldsAway`), one after another: up to and
    /// with the first that told the user something, went wrong or was typed into by the user,
    /// which ends them and shows under their line.
    func exchangeRun(_ groups: ArraySlice<(turnId: String?, items: [Item])>, turns: [String: Turn]) -> [(turnId: String?, items: [Item])] {
        var run: [(turnId: String?, items: [Item])] = []
        for group in groups {
            guard let turn = group.turnId.flatMap({ turns[$0] }), foldsAway(turn, group.items) else { break }
            run.append(group)
            let parts = TurnParts(group.items, turn: turn, builder: self)
            if !parts.failures.isEmpty || told(parts) != nil || typed(in: group.items, turn: turn) != nil { break }
        }
        return run
    }

    /// A run of exchanges: a line naming whom they were with and how many; opened, each one's own
    /// line, close together, each opening to the whole of it.
    func appendExchanges(_ run: [(turnId: String?, items: [Item])], turns: [String: Turn], defaultAgent: String, children: [String: [Item]],
                                 previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        guard let firstTurn = run.first?.turnId else { return }
        let sources = run.flatMap { group in
            leading(TurnParts(group.items, turn: group.turnId.flatMap { turns[$0] }, builder: self)).compactMap(\.source)
        }
        let key = "exchanges:\(firstTurn)"
        let line = fromLine(sources, key: key)
        if !hidesStart(firstTurn) { push(&rows, TranscriptRow(id: key, gap: .exchange, content: .step(line), turnId: nil)) }
        guard line.opened else {
            // What the last one told the user, or how it went wrong, stays in sight; from a message
            // the user typed into it on, all of it.
            guard let last = run.last, let turnId = last.turnId, let turn = turns[turnId] else { return }
            if let typed = typed(in: last.items, turn: turn) {
                return appendReplied(last.items, at: typed, turnId: turnId, turn: turn, defaultAgent: defaultAgent, children: children,
                                     previousAgent: &previousAgent, into: &rows)
            }
            let parts = TurnParts(last.items, turn: turn, builder: self)
            guard !parts.hidesEnd else { return }
            let model = turn.model.map { modelName($0, turn.agent ?? defaultAgent) ?? $0 }
            for failure in parts.failures {
                push(&rows, TranscriptRow(id: failure.id, gap: .item, content: .notice(notice(failure, model: model)), turnId: turnId))
            }
            return appendAlert(parts, turnId: turnId, into: &rows)
        }
        for group in run {
            let start = rows.count
            append(group: group.items, turnId: group.turnId, turn: group.turnId.flatMap { turns[$0] }, defaultAgent: defaultAgent,
                   children: children, previousAgent: &previousAgent, into: &rows)
            // Each one's line close under the one before, a line of them as a list is.
            if start < rows.count, start > 0, rows[start].isSource { rows[start].gap = rows[start - 1].isSource ? .step : .item }
        }
    }

    /// A turn folded whole into the line of the message that started it: in a coordinator, one
    /// another conversation started; anywhere, a schedule's that found nothing new, unless the
    /// user wrote into it.
    func foldsAway(_ turn: Turn?, _ items: [Item]) -> Bool {
        guard let turn, !turn.isReverted else { return false }
        if foldsExchanges, turn.isExchange { return true }
        return turn.foundNothingNew && !items.contains { $0.kind == "user" && Self.shows($0) && RelaySource.of($0, turn: turn, senders: senders) == nil }
    }

    /// For a turn folded into its message's line: whether the line is open, and what became of its
    /// answer (`answerLine`).
    func exchangeSource(_ parts: TurnParts) -> (answered: Notice?, opened: Bool)? {
        guard foldsAway(parts.turn, parts.users),
              let message = parts.users.first(where: { $0.position < parts.started }),
              RelaySource.of(message, turn: parts.turn, senders: senders) != nil else { return nil }
        return (answerLine(parts), opensAll || openedSteps.contains(message.id))
    }

    /// Over the answer of a turn that completed: “回复” and whom it answered, or “已读” and whose
    /// message it was when it answered no one. None where that is not known.
    func answerLine(_ parts: TurnParts) -> Notice? {
        guard let turn = parts.turn, turn.status == "completed", let answered = turn.answeredTo?.array ?? answeredBefore(parts) else { return nil }
        func names(_ froms: [JSONValue]) -> String? {
            let found = froms.compactMap { from in
                RelaySource.of(from: ["kind": "agent", "conversationId": from["conversationId"] ?? .null, "machine": from["machine"] ?? .null], turn: nil, senders: senders)?.name
            }
            let distinct = found.enumerated().filter { found.firstIndex(of: $0.element) == $0.offset }.map(\.element)
            return distinct.isEmpty ? nil : distinct.joined(separator: String(localized: "、", bundle: .module))
        }
        if let names = names(answered) { return Notice(tone: .info, text: String(localized: "回复", bundle: .module), detail: names) }
        return names(parts.users.compactMap { $0.data["from"] }.filter { $0["kind"]?.string == "agent" })
            .map { Notice(tone: .info, text: String(localized: "已读", bundle: .module), detail: $0) }
    }

    /// Whom a turn from before the Host kept that (`Turn.answeredTo`) answered; nil when it cannot be
    /// told: more than one conversation wrote into it, or more than one message when one of them
    /// was not answered.
    private func answeredBefore(_ parts: TurnParts) -> [JSONValue]? {
        guard let turn = parts.turn, let from = parts.users.first?.data["from"], from["kind"]?.string == "agent",
              parts.users.allSatisfy({ $0.data["from"] == from }) else { return nil }
        let atOnce = parts.omitted.parts.contains { $0.part.replied == true } || parts.rest.contains { item in
            item.status == "completed" && ["tool", "name"].contains { item.data[$0]?.string?.hasSuffix("conversation_reply") == true }
        }
        switch turn.ext?["relay"]?["kind"]?.string {
        case "message" where atOnce || turn.noAnswer == nil: return [from]
        case "message" where parts.users.count == 1, "reply" where parts.users.count == 1, "notice" where parts.users.count == 1: return []
        default: return nil
        }
    }

    /// The answer of an exchange, under what became of it.
    func appendAnswer(_ answer: Item, turnId: String, answered: Notice?, into rows: inout [TranscriptRow]) {
        if answer.kind == "assistant" { appendAnswerLine(answered, turnId: turnId, into: &rows) }
        appendText(answer, turnId: turnId, into: &rows)
    }

    func appendAnswerLine(_ answered: Notice?, turnId: String, into rows: inout [TranscriptRow]) {
        guard let answered else { return }
        push(&rows, TranscriptRow(id: "reply:\(turnId)", gap: .item, content: .notice(answered), turnId: turnId))
    }

    /// What the agent told the user in a turn the user did not start (another conversation's, a
    /// schedule's, the Host going on by itself), read as an answer after it.
    func appendAlert(_ parts: TurnParts, turnId: String, into rows: inout [TranscriptRow]) {
        guard let turn = parts.turn, let alert = told(parts) else { return }
        // With the copies the Host kept of what it shows, as an answer's.
        var data: [String: JSONValue] = ["text": .string(alert)]
        if let media = turn.alertMedia { data["media"] = media }
        appendText(Item(id: "alert:\(turnId)", conversationId: turn.conversationId, turnId: turnId, position: Int.max, kind: "assistant",
                        status: "completed", data: .object(data)), turnId: turnId, into: &rows)
    }

    /// The turn's word to the user, when the user did not start it.
    func told(_ parts: TurnParts) -> String? {
        guard let alert = parts.turn?.alert?.trimmingCharacters(in: .whitespacesAndNewlines), !alert.isEmpty else { return nil }
        let typed = parts.users.first(where: { $0.position < parts.started }).map { RelaySource.of($0, turn: parts.turn, senders: senders) == nil } ?? false
        return typed ? nil : alert
    }

    /// A turn's own messages, those before its work, each with where it came from when the user did
    /// not type it.
    func leading(_ parts: TurnParts) -> [(user: Item, source: RelaySource?)] {
        parts.users.filter { $0.position < parts.started && Self.shows($0) }.map { ($0, RelaySource.of($0, turn: parts.turn, senders: senders)) }
    }

    /// A message with nothing to show (some imported sessions have them) gets no row.
    static func shows(_ user: Item) -> Bool {
        !user.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !AttachmentRef.list(user.data["attachments"]).isEmpty
    }

    /// A turn's own messages. Several from elsewhere one after another, those that joined it before
    /// its work as well, are one line, as a coordinator's exchanges in a row are; opened, each of
    /// them in its box.
    func appendLeading(_ parts: TurnParts, turnId: String, into rows: inout [TranscriptRow]) {
        guard !parts.hidesStart else { return }
        let messages = leading(parts)
        var index = 0
        while index < messages.count {
            var end = index
            while end < messages.count, messages[end].source != nil { end += 1 }
            guard end - index > 1 else {
                appendUser(messages[index].user, parts, turnId: turnId, into: &rows)
                index += 1
                continue
            }
            let run = messages[index..<end]
            let key = messages[index].user.id
            let line = fromLine(run.compactMap(\.source), key: key)
            push(&rows, TranscriptRow(id: "from:\(key)", gap: .exchange, content: .step(line), turnId: turnId))
            if line.opened {
                for message in run { appendUser(message.user, parts, turnId: turnId, under: key, last: message.user.id == run.last?.user.id, into: &rows) }
            }
            index = end
        }
    }

    /// The line several messages from elsewhere fold into: whom they came from and how many; the
    /// conversation that sent them all, when one did, a quiet way off it.
    func fromLine(_ sources: [RelaySource], key: String) -> Step {
        var names: [String] = []
        for source in sources {
            // A conversation's project, the same for all of them in a team, is left out.
            let name = source.conversation == nil ? source.name : source.name.components(separatedBy: " · ").last ?? source.name
            if !names.contains(name) { names.append(name) }
        }
        var line = Step(glyph: .dot, verb: String(localized: "来自", bundle: .module),
                        what: String(localized: "\(names.joined(separator: String(localized: "、", bundle: .module))) · \(sources.count) 条", bundle: .module), monospace: false, after: "")
        if let first = sources.first, first.conversation != nil,
           sources.allSatisfy({ $0.conversation == first.conversation && $0.machine == first.machine }) {
            line.link = first.conversation
            line.linkMachine = first.machine
        }
        line.opens = true
        line.key = key
        line.opened = opensAll || openedSteps.contains(key)
        return line
    }
}
