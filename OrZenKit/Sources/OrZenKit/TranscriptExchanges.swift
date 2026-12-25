import Foundation

extension TranscriptBuilder {
    func typed(in group: [Item], turn: Turn?) -> Item? {
        guard foldsExchanges, turn?.isExchange == true, !(turn?.isReverted ?? false) else { return nil }
        return group.first { $0.kind == "user" && Self.shows($0) && RelaySource.of($0, turn: turn, senders: senders) == nil }
    }

    func appendSplit(_ group: [Item], at typed: Item, turnId: String, turn: Turn?, defaultAgent: String, children: [String: [Item]],
                             previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        let head = TurnParts(group.filter { $0.position < typed.position }, turn: turn, builder: self, to: typed.position)
        appendLeading(head, turnId: turnId, into: &rows)
        if exchangeSource(head)?.opened == true { appendWork(head, turnId: turnId, children: children, upTo: typed.position, into: &rows) }
        appendReplied(group, at: typed, turnId: turnId, turn: turn, defaultAgent: defaultAgent, children: children, previousAgent: &previousAgent, into: &rows)
    }

    func appendReplied(_ group: [Item], at typed: Item, turnId: String, turn: Turn?, defaultAgent: String, children: [String: [Item]],
                               previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        let whole = TurnParts(group, turn: turn, builder: self)
        _ = feed.take(inside: turnId, before: typed.position)
        appendAlert(whole, before: typed, turnId: turnId, into: &rows)
        let after = group.filter { $0.position >= typed.position }
        appendItems(after.filter { $0.kind != "error" }, turnId: turnId, turn: turn, defaultAgent: defaultAgent, children: children, from: typed.position,
                    alerted: tells(whole), previousAgent: &previousAgent, into: &rows)
        guard !whole.hidesEnd else { return }
        let model = turn?.model.map { modelName($0, turn?.agent ?? defaultAgent) ?? $0 }
        for failure in whole.failures {
            push(&rows, TranscriptRow(id: failure.id, gap: .item, content: .notice(notice(failure, model: model)), turnId: turnId))
        }
        appendAlert(whole, turnId: turnId, into: &rows)
    }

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

    func exchangeSource(_ parts: TurnParts) -> (answered: Notice?, opened: Bool)? {
        guard foldsAway(parts.turn, parts.users),
              let message = parts.users.first(where: { $0.position < parts.started }),
              RelaySource.of(message, turn: parts.turn, senders: senders) != nil else { return nil }
        return (answerLine(parts), opensAll || openedSteps.contains(message.id))
    }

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

    func appendAnswer(_ answer: Item, turnId: String, answered: Notice?, into rows: inout [TranscriptRow]) {
        if answer.kind == "assistant" { appendAnswerLine(answered, turnId: turnId, into: &rows) }
        appendText(answer, turnId: turnId, into: &rows)
    }

    func appendAnswerLine(_ answered: Notice?, turnId: String, into rows: inout [TranscriptRow]) {
        guard let answered else { return }
        push(&rows, TranscriptRow(id: "reply:\(turnId)", gap: .item, content: .notice(answered), turnId: turnId))
    }

    /// What the turn has to tell the user, with the line an answer has under it: the user reads it
    /// out of the turn, folded or not, and it reaches them as the turn ends.
    func appendAlert(_ parts: TurnParts, turnId: String, into rows: inout [TranscriptRow]) {
        guard tells(parts), let turn = parts.turn else { return }
        appendAlertText(parts, turnId: turnId, into: &rows)
        guard !parts.running else { return }
        var actions = AnswerActions(turnId: turnId, itemId: Self.alertId(turnId), time: turn.completedAt)
        actions.branching = branching.contains(turnId)
        push(&rows, TranscriptRow(id: "actions:\(turnId)", gap: .item, content: .actions(actions), turnId: turnId))
    }

    /// What the turn told the user before they wrote `user` into it, above that message.
    func appendAlert(_ parts: TurnParts, before user: Item, turnId: String, into rows: inout [TranscriptRow]) {
        guard parts.turn?.alertBefore == user.position else { return }
        appendAlertText(parts, turnId: turnId, into: &rows)
    }

    func appendAlertText(_ parts: TurnParts, turnId: String, into rows: inout [TranscriptRow]) {
        guard let turn = parts.turn, let alert = told(parts) else { return }
        var data: [String: JSONValue] = ["text": .string(alert)]
        if let media = turn.alertMedia { data["media"] = media }
        appendText(Item(id: Self.alertId(turnId), conversationId: turn.conversationId, turnId: turnId, position: Int.max, kind: "assistant",
                        status: "completed", data: .object(data)), turnId: turnId, into: &rows)
    }

    /// Whether the turn ends with its words to the user: once they wrote back, with its answer.
    func tells(_ parts: TurnParts) -> Bool { told(parts) != nil && parts.turn?.alertBefore == nil }

    public static func alertId(_ turnId: String) -> String { "alert:\(turnId)" }

    /// The turn whose words to the user an answer line's `itemId` names, which is no item of its own.
    public static func alertTurn(of itemId: String) -> String? {
        itemId.hasPrefix("alert:") ? String(itemId.dropFirst("alert:".count)) : nil
    }

    func told(_ parts: TurnParts) -> String? {
        guard let alert = parts.turn?.alert?.trimmingCharacters(in: .whitespacesAndNewlines), !alert.isEmpty else { return nil }
        let typed = parts.users.first(where: { $0.position < parts.started }).map { RelaySource.of($0, turn: parts.turn, senders: senders) == nil } ?? false
        return typed ? nil : alert
    }

    /// The line an agent ends with after telling the user everything through `notify_user`, in a turn
    /// a schedule started or whose answer goes to no conversation: Claude Code has it write one even
    /// when told not to (2.1.354, 2026-12-23). It folds with the work; the words to the user stay.
    func answersNoOne(_ parts: TurnParts) -> Bool {
        guard let turn = parts.turn, turn.status == "completed", told(parts) != nil,
              parts.answer?.kind == "assistant",
              !turn.isExchange || turn.answeredTo?.array?.isEmpty == true else { return false }
        return parts.users.allSatisfy { !Self.shows($0) || RelaySource.of($0, turn: turn, senders: senders) != nil }
    }

    func leading(_ parts: TurnParts) -> [(user: Item, source: RelaySource?)] {
        parts.users.filter { $0.position < parts.started && Self.shows($0) }.map { ($0, RelaySource.of($0, turn: parts.turn, senders: senders)) }
    }

    static func shows(_ user: Item) -> Bool {
        !user.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !AttachmentRef.list(user.data["attachments"]).isEmpty
    }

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

    func fromLine(_ sources: [RelaySource], key: String) -> Step {
        var names: [String] = []
        for source in sources {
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
