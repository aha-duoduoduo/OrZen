import Foundation
import OrZenKit

/// An agent's own subagent, a step of a conversation, read as a conversation of its own
/// (`SubagentTranscript`): a model that follows the conversation's as the subagent works. Its id
/// is the conversation's, so links and files in it open from that conversation's folder.
@MainActor
final class SubagentStep {
    let model: ConversationModel
    let stepId: String
    private let parent: ConversationModel
    private var listener: UUID?

    init(host: HostModel, parent: ConversationModel, stepId: String) {
        self.parent = parent
        self.stepId = stepId
        model = ConversationModel(id: parent.id)
        model.readOnly = true
        host.pin(stepId, in: parent)
        follow()
        listener = parent.listen { [weak self] in self?.follow() }
    }

    /// Stops following; the screen showing it is gone.
    func close() {
        guard listener != nil else { return }
        if let listener { parent.stopListening(listener) }
        parent.unpin(stepId)
        listener = nil
    }

    private func follow() {
        guard let records = SubagentTranscript.records(of: stepId, items: parent.items, turns: parent.turns) else { return }
        model.show(items: records.items, turns: records.turns)
    }
}
