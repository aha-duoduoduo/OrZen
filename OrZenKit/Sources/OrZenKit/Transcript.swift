import Foundation

/// Turns a conversation's items and turns into rows, the way the design lays out an exchange:
/// your message, a line naming the agent and how long it worked, the work (open while running,
/// folded when done: what the agent said, its steps folded into a line between), the answer and what
/// it produced. A request waiting for you is asked in the composer.
public struct TranscriptBuilder {
    public var cwd: String
    public var agentName: (String) -> String
    public var modelName: (_ model: String?, _ agent: String) -> String?
    /// Turns whose steps the user opened or closed, against the default (open while running).
    public var toggled: Set<String>
    /// Steps, and lines of steps, the user opened.
    public var openedSteps: Set<String>
    /// Every line of steps open, for measuring the longest transcripts.
    public var opensAll = false
    public var markdown: (Item) -> [MarkdownBlock]
    /// Other conversations that sent messages here, by id, with the names to show them by.
    public var senders: [String: String] = [:]
    /// Conversations a line of an extension opens (`display.conversation`, as “已发给”), by id, as
    /// they are called now; a line keeps the name it was given when its conversation is not here.
    public var names: [String: String] = [:]
    /// Answers and thoughts put into Chinese, by item; those in `showingTranslation` show so.
    public var translations: [String: String] = [:]
    public var showingTranslation: Set<String> = []
    public var translating: Set<String> = []
    /// Turns a new conversation is being branched from, until the Host has made it.
    public var branching: Set<String> = []
    /// The conversation this one branched from: a line marks where it left it.
    public var forkedFrom: ForkOrigin?
    /// A team's coordinator: a turn another conversation started (`Turn.isExchange`) is the line
    /// saying where its message came from, all of it opened from that line, its answer going back
    /// there; what it told the user (`Turn.alert`) reads as an answer under the line. A schedule's
    /// turn that found nothing new (`Turn.foundNothingNew`) folds so in any conversation.
    public var foldsExchanges = false
    /// Your messages waiting for the running turn to end, at the foot, faded: the phone has no list
    /// of them over its composer, as the Mac has, and a long press on one takes it back. Those you
    /// did not type wait there on both, as the line saying where they came from.
    public var showsQueued = false
    /// The queue holds after a stop or a failure: its messages wait with no turn running.
    public var queueHeld = false
    /// Where the blanks go of a conversation held in part, as rows are made.
    var feed = SpaceFeed(HeldLayout())

    public init(cwd: String, agentName: @escaping (String) -> String, modelName: @escaping (String?, String) -> String?,
                toggled: Set<String>, openedSteps: Set<String> = [], markdown: @escaping (Item) -> [MarkdownBlock]) {
        self.cwd = cwd; self.agentName = agentName; self.modelName = modelName; self.toggled = toggled
        self.openedSteps = openedSteps; self.markdown = markdown
    }

    /// Tools whose call the request item already shows (the question and its answer).
    static let shownAsRequest: Set<String> = ["AskUserQuestion"]
    /// The agent's own bookkeeping, nothing it did for you: Claude Code loading a tool's description.
    static let plumbing: Set<String> = ["ToolSearch"]

    static let processKinds: Set<String> = [
        "reasoning", "plan", "todo", "command", "file_change", "search", "web", "subagent", "tool", "compaction", "notice"
    ]

    /// `resume`: the conversation's task waiting to send its last turn on, if any. `layout`: what is
    /// not among the items, of a conversation held in part.
    public func rows(items: [Item], turns: [String: Turn], defaultAgent: String, resume: HostTask? = nil, layout: HeldLayout = HeldLayout()) -> [TranscriptRow] {
        var builder = self
        builder.feed = SpaceFeed(layout)
        return builder.made(items: items, turns: turns, defaultAgent: defaultAgent, resume: resume)
    }

    private func made(items: [Item], turns: [String: Turn], defaultAgent: String, resume: HostTask?) -> [TranscriptRow] {
        var previousAgent: (agent: String, model: String?)?
        let shown = items.filter { !$0.deleted && $0.parentId == nil }.sorted { $0.position < $1.position }
        // A request outside any turn, an extension's or a subagent's passed up, is not the work of
        // the turn it comes during, which it must not split: waiting it is asked in the composer,
        // and settled it reads among that turn's steps.
        let visible = shown.filter { !($0.turnId == nil && $0.kind == "request" && $0.status == "pending") }
        var children: [String: [Item]] = [:]
        for item in items where !item.deleted { if let parent = item.parentId { children[parent, default: []].append(item) } }
        for key in children.keys { children[key]?.sort { $0.position < $1.position } }
        var groups: [(turnId: String?, items: [Item])] = []
        var groupOf: [String: Int] = [:]
        for item in visible {
            if let last = groups.last, last.turnId != nil, last.turnId == item.turnId || (item.turnId == nil && (item.kind == "request" || item.kind.hasPrefix("x."))) {
                groups[groups.count - 1].items.append(item)
            } else if let turnId = item.turnId, let own = groupOf[turnId] {
                // What is noted of a turn once it has ended, its changed files, can come after the
                // next turn has begun: it stays with its own turn rather than splitting the next in two.
                groups[own].items.append(item)
            } else {
                if let turnId = item.turnId { groupOf[turnId] = groups.count }
                groups.append((item.turnId, [item]))
            }
        }
        for group in groups { if let turnId = group.turnId, feed.layout.omitted[turnId] != nil, isOpen(group.items, turn: turns[turnId]) { feed.open.insert(turnId) } }
        let firsts = feed.isEmpty ? [] : groups.map { feed.first(of: $0.items) }
        /// The groups from here on up to the next blank.
        func together(from index: Int) -> ArraySlice<(turnId: String?, items: [Item])> {
            guard !feed.isEmpty, let end = (index + 1..<max(index + 1, groups.count)).first(where: { firsts[$0].map(feed.hasSpace(before:)) ?? false }) else { return groups[index...] }
            return groups[index..<end]
        }
        var rows: [TranscriptRow] = []
        var index = 0
        while index < groups.count {
            let turn = groups[index].turnId.flatMap { turns[$0] }
            if !feed.isEmpty {
                guard let first = firsts[index] else { index += 1; continue }
                appendSpaces(before: first, previousAgent: &previousAgent, into: &rows)
            }
            let together = together(from: index)
            // Exchanges one after another, in a coordinator: one line, opened to theirs.
            let exchanges = exchangeRun(together, turns: turns)
            if exchanges.count > 1 {
                appendExchanges(exchanges, turns: turns, defaultAgent: defaultAgent, children: children, previousAgent: &previousAgent, into: &rows)
                index += exchanges.count
                continue
            }
            guard turn?.isReverted == true, let first = groups[index].turnId else {
                append(group: groups[index].items, turnId: groups[index].turnId, turn: turn, defaultAgent: defaultAgent, children: children,
                       previousAgent: &previousAgent, into: &rows)
                // Where a branch left the conversation it came from: under the last turn it copied.
                if let origin = forkedFrom, let copied = turn?.copiedFrom, copied.turnId == origin.turnId, !hidesEnd(groups[index].turnId) {
                    push(&rows, TranscriptRow(id: "fork:\(origin.conversationId)", gap: .exchange,
                                              content: .fork(ForkMark(conversationId: origin.conversationId)), turnId: nil))
                }
                index += 1
                continue
            }
            // A run of rewound turns: one line, and once it is opened the turns themselves, faded.
            var run: [(turnId: String?, items: [Item])] = []
            while index < together.endIndex, groups[index].turnId.flatMap({ turns[$0] })?.isReverted == true {
                run.append(groups[index])
                index += 1
            }
            let key = "reverted:\(first)"
            let open = toggled.contains(key)
            if !hidesStart(first) {
                push(&rows, TranscriptRow(id: key, gap: .exchange,
                                          content: .reverted(RevertedTurns(key: key, count: Set(run.compactMap(\.turnId)).count, expanded: open)), turnId: nil))
            }
            guard open else { continue }
            let start = rows.count
            for group in run {
                append(group: group.items, turnId: group.turnId, turn: group.turnId.flatMap { turns[$0] }, defaultAgent: defaultAgent,
                       children: children, previousAgent: &previousAgent, into: &rows)
            }
            for row in start..<rows.count { rows[row].faded = true }
        }
        appendSpaces(before: .max, previousAgent: &previousAgent, into: &rows)
        appendQueued(turns, into: &rows)
        // The last answer's actions stay in sight on the Mac; in a blank, they are not here.
        if let last = rows.lastIndex(where: { row in
            switch row.content {
            case .actions, .space: true
            default: false
            }
        }), case .actions(var actions) = rows[last].content {
            actions.last = true
            rows[last].content = .actions(actions)
        }
        // The last turn's failure can be sent again, a turn cut short by the Host too (one you
        // stopped has no failure to show); an earlier one has been followed already.
        if let last = groups.last(where: { $0.turnId != nil })?.turnId, ["failed", "interrupted"].contains(turns[last]?.status) {
            for index in rows.indices where rows[index].turnId == last {
                if case .notice(var notice) = rows[index].content, notice.tone == .failure {
                    if let resume, resume.status == "scheduled", let due = resume.dueAt {
                        notice.resume = resume.id
                        let time = TimeText.reset(Date(timeIntervalSince1970: due / 1000))
                        notice.detail = String(localized: "\(time) 自动继续", bundle: .module)
                    } else {
                        notice.retry = true
                    }
                    rows[index].content = .notice(notice)
                }
            }
        }
        return rows
    }

    /// The row of a message just sent from here, the last of the conversation and in no turn yet, as
    /// the whole build has it: made alone, to show at once however long the conversation is.
    public static func sentRow(_ item: Item, after last: TranscriptRow) -> TranscriptRow? {
        let builder = TranscriptBuilder(cwd: "", agentName: { $0 }, modelName: { model, _ in model }, toggled: [], markdown: { _ in [] })
        var rows = [last]
        for row in builder.rows(items: [item], turns: [:], defaultAgent: "") { builder.push(&rows, row) }
        return rows.count == 2 ? rows[1] : nil
    }

    func hidesStart(_ turnId: String?) -> Bool { turnId.flatMap { feed.layout.omitted[$0] }?.first?.first == true }
    func hidesEnd(_ turnId: String?) -> Bool { turnId.flatMap { feed.layout.omitted[$0] }?.last?.last == true }

    /// A group's rows; the coordinator's changes to what the conversation runs on, made while the
    /// turn ran or after it, follow them.
    func append(group: [Item], turnId: String?, turn: Turn?, defaultAgent: String, children: [String: [Item]],
                        previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        let changes = group.filter(Self.isSettingsChange)
        let own = changes.isEmpty ? group : group.filter { !Self.isSettingsChange($0) }
        if !own.isEmpty {
            appendItems(own, turnId: turnId, turn: turn, defaultAgent: defaultAgent, children: children, previousAgent: &previousAgent, into: &rows)
        }
        guard !hidesEnd(turnId) else { return }
        for change in changes { appendSettingsChange(change, into: &rows) }
    }

    /// A line saying who changed what the conversation runs on, from what to what: in the look of
    /// the line saying where a message came from, the coordinator a quiet way off it.
    static func isSettingsChange(_ item: Item) -> Bool { item.kind == "x.relay.settings" && item.turnId == nil }

    func appendSettingsChange(_ item: Item, into rows: inout [TranscriptRow]) {
        let by = item.data["by"]?.string
        // Its project, the conversation's own, is left out.
        let who = by.flatMap { names[$0] }?.components(separatedBy: " · ").last ?? item.data["byTitle"]?.string ?? ""
        let named = who.contains("协调") ? who : String(localized: "协调者 \(who)", bundle: .module)
        let key = "settings:\(item.id)"
        var line = Step(glyph: .dot, what: "\(named) \(item.data["text"]?.string ?? "")")
        line.link = by
        // Cut short on a narrow screen, it opens to the whole of it.
        line.opens = true
        line.opensWhenCut = true
        line.key = key
        line.opened = opensAll || openedSteps.contains(key)
        push(&rows, TranscriptRow(id: key, gap: .exchange, content: .step(line), turnId: nil))
        guard line.opened else { return }
        var detail = StepDetail(style: .prose, text: line.what)
        detail.full = true
        detail.underSource = true
        push(&rows, TranscriptRow(id: "\(key)#detail", gap: .step, content: .detail(detail), turnId: nil))
    }

    /// `from`: from there on, part of a turn laid out as one the user started (`appendReplied`): not folded as an
    /// exchange, and what the turn told the user shows outside it.
    func appendItems(_ group: [Item], turnId: String?, turn: Turn?, defaultAgent: String, children: [String: [Item]], from typedAt: Int? = nil,
                             previousAgent: inout (agent: String, model: String?)?, into rows: inout [TranscriptRow]) {
        guard let turnId else {
            for item in group {
                if item.kind == "request" {
                    appendStep(item, depth: 0, turnId: nil, children: children, into: &rows)
                } else {
                    push(&rows, TranscriptRow(id: item.id, gap: .item, content: .notice(notice(item)), turnId: nil))
                }
            }
            return
        }
        let own = typedAt != nil
        if !own, let typed = typed(in: group, turn: turn) {
            return appendSplit(group, at: typed, turnId: turnId, turn: turn, defaultAgent: defaultAgent, children: children,
                               previousAgent: &previousAgent, into: &rows)
        }
        let parts = TurnParts(group, turn: turn, builder: self, from: typedAt ?? .min)
        // The turn's own messages first; one sent while it ran stands where it was sent.
        appendLeading(parts, turnId: turnId, into: &rows)
        let agent = turn?.agent ?? defaultAgent
        // An exchange with another conversation, in a coordinator, or a schedule's turn that found
        // nothing new: folded into its message's line, what goes wrong and what was meant for the
        // user still in sight.
        let exchange = own ? nil : exchangeSource(parts)
        if let exchange, !exchange.opened {
            guard !parts.hidesEnd else { return }
            let model = turn?.model.map { modelName($0, agent) ?? $0 }
            for failure in parts.failures {
                push(&rows, TranscriptRow(id: failure.id, gap: .item, content: .notice(notice(failure, model: model)), turnId: turnId))
            }
            return appendAlert(parts, turnId: turnId, into: &rows)
        }
        let open = parts.running != toggled.contains(turnId)
        if !parts.hidesStart, turn != nil || parts.hidden > 0 || parts.answer != nil {
            appendHeader(parts, turnId: turnId, agent: agent, open: open, previousAgent: &previousAgent, into: &rows)
        }
        if open {
            appendWork(parts, turnId: turnId, children: children, answered: exchange?.answered, into: &rows)
        } else if !parts.hidesEnd {
            appendPlan(parts, turnId: turnId, into: &rows)
            if parts.answer?.kind != "assistant" { appendAnswerLine(exchange?.answered, turnId: turnId, into: &rows) }
            if let answer = parts.answer { appendAnswer(answer, turnId: turnId, answered: exchange?.answered, into: &rows) }
            // Where the answer stopped, under its last words; a message that came after them, too
            // late to be answered, follows.
            appendStop(parts, turnId: turnId, into: &rows)
            for user in parts.joined where user.position > parts.workEnd { appendUser(user, parts, turnId: turnId, into: &rows) }
        }
        guard !parts.hidesEnd else { return }
        appendAfterWork(parts, turnId: turnId, agent: agent, children: children, into: &rows)
        if !own { appendAlert(parts, turnId: turnId, into: &rows) }
    }

    /// Settles a row's gap from what it follows, so spacing is decided in one place.
    func push(_ rows: inout [TranscriptRow], _ row: TranscriptRow) {
        var row = row
        if case .space = row.content {
            rows.append(row)
            return
        }
        guard let previous = rows.last else {
            row.gap = .none
            rows.append(row)
            return
        }
        switch (previous.content, row.content) {
        // The turns a rewind folded follow their line closely, as a turn's steps do its header.
        case (.reverted, _): row.gap = .item
        // The line saying where a message came from keeps to it, and stands off what is above it
        // as the message would; folded, it stands for the message, and what follows keeps from it
        // as from the message.
        case (.step, .user(let message)) where previous.isSource && message.relayed: row.gap = .step
        // Folded lines one after another keep together, as a list; so do the messages one line opened.
        case (.step, .step) where previous.isSource && row.isSource: row.gap = .step
        case (.user(let above), .user(let message)) where above.relayed && message.relayed && message.folds != nil: row.gap = .item
        case (_, .step) where row.isSource: row.gap = .exchange
        case (.step, .header) where previous.isSource, (.step, .block) where previous.isSource, (.step, .step) where previous.isSource:
            row.gap = .turn
        case (_, .user): row.gap = .exchange
        case (.user, .header), (.user, .block), (.user, .step): row.gap = .turn
        case (_, .header): row.gap = .exchange
        case (.header, .step): row.gap = .stepsEdge
        case (.step, .step), (.step, .detail), (.detail, .step), (.detail, .detail): row.gap = .step
        // A heading belongs to what follows it: more space above than below, after steps too.
        case (.step, .block(.heading)), (.detail, .block(.heading)): row.gap = .section
        case (.detail, .block): row.gap = .item
        case (.header, .block): row.gap = .afterHeader
        case (.step, .block): row.gap = .item
        case (_, .block(.heading)): row.gap = .section
        case (.block(.heading), .block): row.gap = .afterHeader
        case (.block(.paragraph), .block(.list)): row.gap = .afterHeader
        case (.summary, .summary), (.summary, .detail): row.gap = .step
        case (_, .actions): row.gap = .step
        default: row.gap = .item
        }
        rows.append(row)
    }
}
