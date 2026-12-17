import Foundation
import OrZenKit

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
