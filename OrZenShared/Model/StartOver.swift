import OrZenKit

/// A failed turn just retried successfully, so a composer still holding its unedited copy can clear
/// it without touching anything the user changed or added.
struct RetriedMessage: Equatable {
    var target: MessageTarget
    var seq: Int
}

/// A message returned to the composer when sending failed without confirmation from the Host:
/// if the Host did record it (learned on reconnect or when the failed turn is retried), only this
/// unedited copy leaves the composer, never words or files the user changed or added since.
struct ReturnedSend: Equatable {
    var sentMessage: String
    var sentAttachmentIds: [String]
    var beforePosition: Int
    /// The exact text that belonged to this failed send in the composer field.
    var returnedText: String
    /// Set when `giveBack` placed `returnedText` ahead of text already typed (`returnedText + "\n\n"`).
    var prependedPrefix: String?
    /// The attachment IDs and pasted-text snippets that belonged to this failed send.
    var attachmentIds: [String]
    var pasted: [String]

    /// Removes the unedited text of this returned send from `current`, returning the remaining
    /// text, or `nil` when the user edited the returned words and the field should stay as is.
    func stripText(from current: String) -> String? {
        if returnedText.isEmpty { return current }
        if current == returnedText { return "" }
        if let prefix = prependedPrefix, !prefix.isEmpty, current.hasPrefix(prefix) {
            return String(current.dropFirst(prefix.count))
        }
        return nil
    }

    func matches(retried target: MessageTarget) -> Bool {
        target.text == sentMessage && target.attachments.map(\.id) == sentAttachmentIds
    }

    static func exact(for target: MessageTarget) -> ReturnedSend {
        let ids = target.attachments.map(\.id)
        return ReturnedSend(
            sentMessage: target.text, sentAttachmentIds: ids, beforePosition: 0,
            returnedText: target.text, prependedPrefix: nil, attachmentIds: ids, pasted: []
        )
    }

    /// Removes at most one matching item per returned attachment id or pasted snippet, leaving any
    /// attachments the user added afterwards in place.
    @discardableResult
    func removeAttachments<T>(from list: inout [T], idOf: (T) -> String?, pastedOf: (T) -> String? = { _ in nil },
                              onRemove: (T) -> Void = { _ in }) -> Bool {
        var remainingIds = attachmentIds
        var remainingPasted = pasted
        var removed = false
        list.removeAll { item in
            if let id = idOf(item), let index = remainingIds.firstIndex(of: id) {
                remainingIds.remove(at: index)
                onRemove(item)
                removed = true
                return true
            }
            if let text = pastedOf(item), let index = remainingPasted.firstIndex(of: text) {
                remainingPasted.remove(at: index)
                onRemove(item)
                removed = true
                return true
            }
            return false
        }
        return removed
    }
}

/// Going back to before one of your turns, the same on the Mac and the phone: “Start over from
/// here”, “Edit and start over”, a failed turn sent again, after another model too. The turn and
/// those after it fold away as rewound and the message goes in its place; only when the Host would
/// put files back as well is the person asked first (`ask`: the files, and whether to put them
/// back too; nil stays). Or a new conversation that ends with the turn.
extension AppModel {
    /// What can be done from one of your messages: start over while the conversation is idle and
    /// the turn not rewound; branch from a turn that has finished.
    func messageActions(_ target: MessageTarget, faded: Bool) -> (startOver: Bool, branch: Bool) {
        guard let host = host(target.host) else { return (false, false) }
        let idle = host.conversations[target.conversationId]?.status == .idle
        let turn = host.open(target.conversationId).turns[target.turnId]
        return (idle && !faded, !faded && turn.map { !$0.isRunning && !$0.isQueued } == true)
    }

    /// `going`: the choice is made and the message goes to the Host, the moment an edit is out.
    /// `went`: whether the conversation went back, not when the person backed out or the Host
    /// could not.
    func startOver(_ target: MessageTarget, text: String?, attachments: [String], ask: @escaping @MainActor ([CheckpointFile]) async -> Bool?,
                   going: @escaping @MainActor () -> Void = {}, went: @escaping @MainActor (Bool) -> Void = { _ in }) {
        guard let host = host(target.host) else { return went(false) }
        Task {
            do {
                went(try await startOver(on: host, target, text: text, attachments: attachments, ask: ask, going: going))
            } catch {
                lastError = error.localizedDescription
                went(false)
            }
        }
    }

    /// A failed turn sent again on the same model: clears any unedited copy left in the composer
    /// once the retry goes through.
    func retry(_ target: MessageTarget, ask: @escaping @MainActor ([CheckpointFile]) async -> Bool?) {
        startOver(target, text: target.text, attachments: target.attachments.map(\.id), ask: ask, went: { [weak self] went in
            if went { self?.noteRetried(target) }
        })
    }

    /// A failed turn again on another model, picked where the model could not be used: asked
    /// first, so backing out leaves the model as it was; then the change, so the message goes out
    /// with the new model.
    func retry(_ target: MessageTarget, agent: String, model: String?, ask: @escaping @MainActor ([CheckpointFile]) async -> Bool?) {
        guard let host = host(target.host), let conversation = host.conversations[target.conversationId] else { return }
        Task {
            do {
                guard let restore = try await restoreChoice(on: host, target, ask: ask) else { return }
                try await host.changeModel(conversation, agent: agent, model: model)
                try await goBack(on: host, target, restore: restore, text: target.text, attachments: target.attachments.map(\.id))
                noteRetried(target)
            } catch {
                lastError = error.localizedDescription
            }
        }
    }

    func noteRetried(_ target: MessageTarget) {
        retriedMessage = RetriedMessage(target: target, seq: (retriedMessage?.seq ?? 0) + 1)
    }

    private func startOver(on host: HostModel, _ target: MessageTarget, text: String?, attachments: [String],
                           ask: @MainActor ([CheckpointFile]) async -> Bool?, going: @MainActor () -> Void) async throws -> Bool {
        guard let restore = try await restoreChoice(on: host, target, ask: ask) else { return false }
        going()
        try await goBack(on: host, target, restore: restore, text: text, attachments: attachments)
        return true
    }

    /// The files that go back too, those the person was shown: asked only when there are some;
    /// empty when they stay, nil when the person backed out.
    private func restoreChoice(on host: HostModel, _ target: MessageTarget, ask: @MainActor ([CheckpointFile]) async -> Bool?) async throws -> [String]? {
        let files = try await host.restorePreview(target.conversationId, turnId: target.turnId)
        if files.isEmpty { return [] }
        guard let restore = await ask(files) else { return nil }
        return restore ? files.map(\.path) : []
    }

    private func goBack(on host: HostModel, _ target: MessageTarget, restore paths: [String], text: String?, attachments: [String]) async throws {
        try await host.startOver(target.conversationId, turnId: target.turnId, restoring: paths, text: text, attachments: attachments)
    }

    /// A new conversation that ends with this turn, opened. Until the Host has made it, the turn
    /// shows it on its way, and branching the turn again does nothing: a second tap while waiting
    /// is not a second conversation.
    func branch(_ target: MessageTarget) {
        guard let host = host(target.host) else { return }
        let source = host.open(target.conversationId)
        guard !source.branching.contains(target.turnId) else { return }
        source.branch(target.turnId, waiting: true)
        Task {
            defer { source.branch(target.turnId, waiting: false) }
            do {
                let conversation = try await host.fork(target.conversationId, through: target.turnId)
                selection = .conversation(host: host.id, id: conversation.id)
            } catch {
                lastError = error.localizedDescription
            }
        }
    }
}
