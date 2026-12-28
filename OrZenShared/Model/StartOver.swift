import Foundation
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
    var prependedPrefix: String?
    /// The attachment IDs and pasted-text snippets that belonged to this failed send.
    var attachmentIds: [String]
    var pasted: [String]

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
/// put files back as well is the person asked first (`ask`: the files, whose work in the
/// background may still change them, and whether to put them back too; nil stays). Or a new conversation that ends with the turn.
extension AppModel {
    func messageActions(_ target: MessageTarget, faded: Bool) -> (startOver: Bool, branch: Bool) {
        guard let host = host(target.host) else { return (false, false) }
        let idle = host.conversations[target.conversationId]?.status == .idle
        let turn = host.open(target.conversationId).turns[target.turnId]
        let going = host.open(target.conversationId).edited.values.contains(where: \.going)
        return (idle && !faded && !going, !faded && turn.map { !$0.isRunning && !$0.isQueued } == true)
    }

    /// `edited`: the message as it was edited, in the old one's place from now until it is recorded.
    func startOver(_ target: MessageTarget, text: String?, attachments: [String], edited: EditedMessage? = nil,
                   ask: @escaping @MainActor (RestoreResult) async -> Bool?,
                   going: @escaping @MainActor () -> Void = {}, went: @escaping @MainActor (Bool) -> Void = { _ in }) {
        guard let host = host(target.host) else { return went(false) }
        let source = edited.map { _ in host.open(target.conversationId) }
        if let edited { source?.showEdited(edited, for: target.turnId) }
        func ended(_ sent: Bool) {
            source?.edited(target.turnId, went: sent)
            went(sent)
        }
        Task {
            do {
                ended(try await startOver(on: host, target, text: text, attachments: attachments, ask: ask, going: going))
            } catch {
                lastError = error.localizedDescription
                ended(false)
            }
        }
    }

    /// A failed turn sent again on the same model: clears any unedited copy left in the composer
    /// once the retry goes through.
    func retry(_ target: MessageTarget, ask: @escaping @MainActor (RestoreResult) async -> Bool?) {
        startOver(target, text: target.text, attachments: target.attachments.map(\.id), ask: ask, went: { [weak self] went in
            if went { self?.noteRetried(target) }
        })
    }

    /// A failed turn again on another model, picked where the model could not be used: asked
    /// first, so backing out leaves the model as it was; then the change, so the message goes out
    /// with the new model.
    func retry(_ target: MessageTarget, agent: String, model: String?, ask: @escaping @MainActor (RestoreResult) async -> Bool?) {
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
                           ask: @MainActor (RestoreResult) async -> Bool?, going: @MainActor () -> Void) async throws -> Bool {
        guard let restore = try await restoreChoice(on: host, target, ask: ask) else { return false }
        going()
        try await goBack(on: host, target, restore: restore, text: text, attachments: attachments)
        return true
    }

    /// What to put back, none of it, or nil when the person stays.
    private func restoreChoice(on host: HostModel, _ target: MessageTarget, ask: @MainActor (RestoreResult) async -> Bool?) async throws -> RestoreResult?? {
        let preview = try await host.restorePreview(target.conversationId, turnId: target.turnId)
        if preview.files.isEmpty { return .some(nil) }
        guard let restore = await ask(preview) else { return nil }
        return .some(restore ? preview : nil)
    }

    private func goBack(on host: HostModel, _ target: MessageTarget, restore preview: RestoreResult?, text: String?, attachments: [String]) async throws {
        try await host.startOver(target.conversationId, turnId: target.turnId, restoring: preview, text: text, attachments: attachments)
    }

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

extension [RestoreResult.Working] {
    /// Whose work in the background may change the files again once they are back.
    var warning: String? {
        guard !isEmpty else { return nil }
        let names = map { "“\($0.title.isEmpty ? String(localized: "新对话") : $0.title)”" }.formatted(.list(type: .and))
        return String(localized: "\(names)还在后台运行，可能再改动这些文件")
    }
}
