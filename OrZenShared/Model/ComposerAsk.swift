import Foundation
import Observation
import OrZenKit

/// The request the composer asks, at its top: an agent's questions one at a time, or a permission,
/// a plan or an extension's request decided by a choice; what is written below answers a question,
/// or declines an agent's permission or plan in words.
@MainActor @Observable
final class ComposerAsk {
    enum Content {
        case questions(QuestionAnswering)
        case decision(RequestDecision)
    }

    let itemId: String
    /// The machine that asks, which takes the answer: the conversation's, or, for the machine's own
    /// request, the machine it came from.
    weak var host: HostModel?
    /// The machine's own, in no conversation.
    var machine = false
    private(set) var content: Content
    /// Decided: the composer lets the request go while the Host takes the answer; back should it not
    /// get there.
    var sent = false

    init(itemId: String, content: Content) {
        self.itemId = itemId
        self.content = content
    }

    var questions: QuestionAnswering? { if case .questions(let questions) = content { questions } else { nil } }
    var decision: RequestDecision? { if case .decision(let decision) = content { decision } else { nil } }
    var isSent: Bool { sent || questions?.sent == true }

    /// Words written in the composer answer it: an extension's takes its buttons alone, and words
    /// go to the conversation as ever.
    var takesWords: Bool { decision.map { $0.placeholder != nil } ?? true }

    /// What writing in the composer is for while this is asked.
    var placeholder: String { decision?.placeholder ?? questions?.current.placeholder ?? String(localized: "自己写") }

    /// A permission, plan or extension's request asked again from what is known now, changed: a
    /// plan's modes come with the agent's description, which may arrive after the request; an
    /// extension's word beside it may change while it waits.
    func update(_ item: Item, conversation: Conversation?, host: HostModel) -> Bool {
        guard let decision else { return false }
        let fresh = RequestDecision.of(item, conversation: conversation, host: host, machine: machine)
        guard fresh != decision else { return false }
        content = .decision(fresh)
        return true
    }

    // MARK: Answering

    /// The answer, to the machine that asks: the request goes while it takes the answer, and is
    /// asked again should the answer not get there. Whether it got there.
    @discardableResult
    func answer(_ answer: JSONValue, app: AppModel) async -> Bool {
        guard let host else { return false }
        sent = true
        do {
            try await host.respond(to: itemId, answer)
            return true
        } catch {
            sent = false
            questions?.returned()
            app.lastError = error.localizedDescription
            return false
        }
    }

    /// A permission's, plan's or extension's choice: answered at once, a plan's mode kept for the next.
    func decide(_ choice: RequestDecision.Choice, _ answer: JSONValue, app: AppModel) {
        guard !isSent, let decision else { return }
        if let mode = choice.mode, let agent = decision.agent { PlanApproval.remember(mode, agent: agent) }
        Task { await self.answer(answer, app: app) }
    }

    /// Words written while `request` waits reply to it: no, and what to do instead, as Claude Code's
    /// own prompt takes it. Through the request the composer asks when it is that one, so it is asked
    /// again should the words not get there. Whether they got there.
    static func reply(_ text: String, to request: Item, asked: ComposerAsk?, host: HostModel?, app: AppModel) async -> Bool {
        let answer: JSONValue = ["decision": "deny", "message": .string(text)]
        if let asked, asked.itemId == request.id { return await asked.answer(answer, app: app) }
        guard let host else { return false }
        do {
            try await host.respond(to: request.id, answer)
            return true
        } catch {
            app.lastError = error.localizedDescription
            return false
        }
    }

    /// The request waiting first, as the composer asks it; `respond` takes a question's answers.
    static func of(_ item: Item, conversation: Conversation?, host: HostModel, machine: Bool = false, respond: @escaping (JSONValue) -> Void) -> ComposerAsk {
        let ask = if let questions = item.questions, !questions.isEmpty {
            ComposerAsk(itemId: item.id, content: .questions(QuestionAnswering(itemId: item.id, questions: questions, answer: respond)))
        } else {
            ComposerAsk(itemId: item.id, content: .decision(RequestDecision.of(item, conversation: conversation, host: host, machine: machine)))
        }
        ask.host = host
        ask.machine = machine
        return ask
    }

    /// The same, its questions' answers sent by `answer`.
    static func of(_ item: Item, conversation: Conversation?, host: HostModel, machine: Bool = false, app: AppModel) -> ComposerAsk {
        let made = WeakAsk()
        let ask = of(item, conversation: conversation, host: host, machine: machine) { answer in
            guard let ask = made.ask else { return }
            Task { await ask.answer(answer, app: app) }
        }
        made.ask = ask
        return ask
    }
}

/// The request its questions' answers go through, made after them.
@MainActor
private final class WeakAsk {
    weak var ask: ComposerAsk?
}

/// A request a composer may ask, and the machine that takes its answer.
struct WaitingAsk {
    let item: Item
    let host: HostModel
    /// The machine's own, in no conversation.
    let machine: Bool

    /// What a composer asks, in order: its conversation's own requests, then the machine's own of
    /// every machine reached, which show in whatever conversation is open, or on the new page,
    /// written into none (the user's choice of 2026-11-18).
    @MainActor static func all(app: AppModel, host: HostModel?, model: ConversationModel?) -> [WaitingAsk] {
        let own = host.map { host in (model?.waitingRequests ?? []).map { WaitingAsk(item: $0, host: host, machine: false) } } ?? []
        return own + app.machineRequests.map { WaitingAsk(item: $0.item, host: $0.host, machine: true) }
    }
}
