import Foundation
import Observation
import OrZenKit

@MainActor @Observable
final class ComposerAsk {
    enum Content {
        case questions(QuestionAnswering)
        case decision(RequestDecision)
    }

    let itemId: String
    weak var host: HostModel?
    var machine = false
    private(set) var content: Content
    var sent = false

    init(itemId: String, content: Content) {
        self.itemId = itemId
        self.content = content
    }

    var questions: QuestionAnswering? { if case .questions(let questions) = content { questions } else { nil } }
    var decision: RequestDecision? { if case .decision(let decision) = content { decision } else { nil } }
    var isSent: Bool { sent || questions?.sent == true }

    var takesWords: Bool { decision.map { $0.placeholder != nil } ?? true }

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

    func decide(_ choice: RequestDecision.Choice, _ answer: JSONValue, app: AppModel) {
        guard !isSent, let decision else { return }
        if let mode = choice.mode, let agent = decision.agent { PlanApproval.remember(mode, agent: agent) }
        Task { await self.answer(answer, app: app) }
    }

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

@MainActor
private final class WeakAsk {
    weak var ask: ComposerAsk?
}

struct WaitingAsk {
    let item: Item
    let host: HostModel
    let machine: Bool

    /// What a composer asks, in order: its conversation's own requests, then the machine's own of
    /// every machine reached, which show in whatever conversation is open, or on the new page,
    /// written into none (the user's choice of 2026-11-18).
    @MainActor static func all(app: AppModel, host: HostModel?, model: ConversationModel?) -> [WaitingAsk] {
        let own = host.map { host in (model?.waitingRequests ?? []).map { WaitingAsk(item: $0, host: host, machine: false) } } ?? []
        return own + app.machineRequests.map { WaitingAsk(item: $0.item, host: $0.host, machine: true) }
    }
}
