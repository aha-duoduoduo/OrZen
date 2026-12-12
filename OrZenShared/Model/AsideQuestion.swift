import Foundation
import OrZenKit

/// A side question about a conversation, as the Mac's card and the phone's ask it
/// (`AsideController`, `AsideCard`): what the card says in place of its text, its name, the words not
/// sent yet, and asking. The first question takes the conversation's context, a fork of it to its
/// last finished turn, once it has one. Each card keeps its own field, controls and layout.
@MainActor
final class AsideQuestion {
    let app: AppModel
    let host: HostModel
    /// The conversation it asks about.
    let sourceId: String
    /// The side question, once its first question is asked.
    private(set) var asideId: String?
    /// The first question as written so far, kept while its card is put away or its page left.
    var draft = "" {
        didSet { if draft != oldValue { opened() } }
    }
    /// A question on its way to the Host.
    private(set) var sending = false

    init(app: AppModel, host: HostModel, sourceId: String, asideId: String?) {
        self.app = app
        self.host = host
        self.sourceId = sourceId
        self.asideId = asideId
    }

    var source: Conversation? { host.conversations[sourceId] }
    var aside: Conversation? { asideId.flatMap { host.conversations[$0] } }

    /// Why nothing can be asked: the conversation gone, or a Host too old to ask. The card shows
    /// only that.
    var unavailable: String? {
        guard source != nil else { return String(localized: "对话已不在了") }
        // Offline, what this device keeps shows; once connected the Host says what it offers.
        guard !host.isConnected || host.offers("aside.ask") else { return String(localized: "这台主机的 Host 需要更新") }
        return nil
    }

    /// What shows where its text would: why nothing can be asked, or the machine offline with
    /// nothing asked yet. Asked, offline shows what this device keeps of it, nothing over it.
    var note: String? {
        unavailable ?? (host.isConnected || aside != nil ? nil : String(localized: "主机离线"))
    }

    /// Asked, on its way, or with words written: one with none of these is not yet a side question
    /// to come back to.
    var counts: Bool { asideId != nil || sending || isUnsent }
    var isUnsent: Bool { asideId == nil && !sending && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// Its card is in front, or is written on: the one to show first the next time (`AsideMemory`).
    func opened() { if counts { app.asides.note(self) } }

    /// What its card is called: 旁问：and the conversation's title as it is now, so it is never
    /// taken for the conversation itself. A title someone gave it (renamed, or written again by a
    /// model when it was opened as a conversation) is its own and shows instead; the Host gives a
    /// side question none of its own otherwise.
    var name: String { Self.name(of: aside, about: source) }

    static func name(of aside: Conversation?, about source: Conversation?) -> String {
        if let aside, (aside.titleSource ?? "auto") != "auto", !aside.title.isEmpty { return aside.title }
        guard let source else { return "" }
        let title = source.title.isEmpty ? String(localized: "新对话") : source.title
        return String(localized: "旁问：\(title)")
    }

    /// Words from the conversation quoted at the start of what is written.
    static func quoting(_ quote: String, before written: String) -> String {
        let quoted = quote.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", omittingEmptySubsequences: false)
            .map { "> " + $0 }.joined(separator: "\n")
        return quoted + "\n\n" + written.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Words that can be asked now.
    func canAsk(_ text: String) -> Bool { !text.isEmpty && !sending && source != nil && host.isConnected }

    /// Asks `text`: the first question starts the side question, later ones go on in it. `done`
    /// once the Host has it, true if it was taken; failing, the error is shown and the card gives
    /// the words back.
    func ask(_ text: String, done: @escaping @MainActor (_ taken: Bool) -> Void) {
        guard canAsk(text), let source else { return }
        let host = host, followUp = asideId
        sending = true
        Task { [weak self] in
            var taken = true
            do {
                if let followUp {
                    try await host.send(text: text, to: followUp)
                } else {
                    let sent: SendResult = try await host.request("aside.ask", [
                        "conversationId": .string(source.id), "text": .string(text),
                        "context": .bool(source.lastTurnStatus != nil), "requestId": .string(UUID().uuidString)
                    ])
                    self?.asideId = sent.conversationId
                }
            } catch {
                taken = false
                self?.app.lastError = error.localizedDescription
            }
            self?.sending = false
            done(taken)
        }
    }
}

/// The side questions of each conversation as they were opened, while the app runs: which one its
/// cards show first, and the words written on one not sent yet, for a deck made again.
@MainActor
final class AsideMemory {
    /// The latest opened first.
    private var opened: [String: [AsideQuestion]] = [:]

    private func key(_ host: HostModel, _ conversationId: String) -> String { "\(host.id)|\(conversationId)" }

    func note(_ question: AsideQuestion) {
        let key = key(question.host, question.sourceId)
        opened[key, default: []].removeAll { $0 === question || ($0.asideId != nil && $0.asideId == question.asideId) }
        opened[key, default: []].insert(question, at: 0)
    }

    /// Written and not sent, in the order they were opened.
    func unsent(host: HostModel, conversationId: String) -> [AsideQuestion] {
        (opened[key(host, conversationId)] ?? []).filter(\.isUnsent)
    }

    /// Which of a deck's cards is in front as the deck comes up: the side question opened last,
    /// else, as after a restart, the one used last. Nil without one: the list is.
    func front<Card>(of cards: [Card], host: HostModel, conversationId: String, question: (Card) -> AsideQuestion?) -> Int? {
        let asked = cards.map(question)
        for last in opened[key(host, conversationId)] ?? [] where last.counts {
            if let index = asked.firstIndex(where: { $0 === last || ($0?.asideId != nil && $0?.asideId == last.asideId) }) { return index }
        }
        return asked.indices.filter { asked[$0]?.asideId != nil }
            .max { (asked[$0]?.aside?.activityAt ?? "") < (asked[$1]?.aside?.activityAt ?? "") }
    }
}
