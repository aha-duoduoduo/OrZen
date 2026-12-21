import Foundation
import OrZenKit

@MainActor
final class AsideQuestion {
    let app: AppModel
    let host: HostModel
    let sourceId: String
    private(set) var asideId: String?
    var draft = "" {
        didSet { if draft != oldValue { opened() } }
    }
    /// Passages quoted before it is asked, shown above its field as the composer's are, without a
    /// note on each: what is written in the field is the question about them.
    var quotes: [QuoteDraft] = [] {
        didSet { if quotes != oldValue { opened() } }
    }
    private(set) var sending = false

    init(app: AppModel, host: HostModel, sourceId: String, asideId: String?) {
        self.app = app
        self.host = host
        self.sourceId = sourceId
        self.asideId = asideId
    }

    var source: Conversation? { host.conversations[sourceId] }
    var aside: Conversation? { asideId.flatMap { host.conversations[$0] } }

    var unavailable: String? {
        guard source != nil else { return String(localized: "对话已不在了") }
        guard !host.isConnected || host.offers("aside.ask") else { return String(localized: "这台主机的 Host 需要更新") }
        return nil
    }

    var note: String? {
        unavailable ?? (host.isConnected || aside != nil ? nil : String(localized: "主机离线"))
    }

    var counts: Bool { asideId != nil || sending || isUnsent }
    var isUnsent: Bool { asideId == nil && !sending && (!quotes.isEmpty || !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) }

    func forgetDraft() {
        draft = ""
        quotes = []
    }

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

    func canAsk(_ text: String) -> Bool { !text.isEmpty && !sending && source != nil && host.isConnected }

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

@MainActor
final class AsideMemory {
    private var opened: [String: [AsideQuestion]] = [:]

    private func key(_ host: HostModel, _ conversationId: String) -> String { "\(host.id)|\(conversationId)" }

    func note(_ question: AsideQuestion) {
        let key = key(question.host, question.sourceId)
        opened[key, default: []].removeAll { $0 === question || ($0.asideId != nil && $0.asideId == question.asideId) }
        opened[key, default: []].insert(question, at: 0)
    }

    func unsent(host: HostModel, conversationId: String) -> [AsideQuestion] {
        (opened[key(host, conversationId)] ?? []).filter(\.isUnsent)
    }

    func front<Card>(of cards: [Card], host: HostModel, conversationId: String, question: (Card) -> AsideQuestion?) -> Int? {
        let asked = cards.map(question)
        for last in opened[key(host, conversationId)] ?? [] where last.counts {
            if let index = asked.firstIndex(where: { $0 === last || ($0?.asideId != nil && $0?.asideId == last.asideId) }) { return index }
        }
        return asked.indices.filter { asked[$0]?.asideId != nil }
            .max { (asked[$0]?.aside?.activityAt ?? "") < (asked[$1]?.aside?.activityAt ?? "") }
    }
}
