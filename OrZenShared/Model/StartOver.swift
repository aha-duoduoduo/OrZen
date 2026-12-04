import OrZenKit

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
            } catch {
                lastError = error.localizedDescription
            }
        }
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
