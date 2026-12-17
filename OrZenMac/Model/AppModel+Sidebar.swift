import Foundation
import OrZenKit

extension AppModel {
    var listed: [Selection] {
        SidebarRow.rows(self).compactMap { row in
            switch row {
            case .conversation(let host, let id, _, _), .more(_, let host, let id, _): .conversation(host: host, id: id)
            default: nil
            }
        }
    }

    func selectConversation(offset: Int) {
        let list = listed
        guard !list.isEmpty else { return }
        let index = list.firstIndex(of: selection).map { ($0 + offset + list.count) % list.count } ?? (offset > 0 ? 0 : list.count - 1)
        open(list[index])
    }

    func selectConversation(number: Int) {
        let list = listed
        guard number >= 1, number <= list.count else { return }
        open(list[number - 1])
    }
}

extension AppModel {
    func allowPendingRequest() {
        guard let current, let request = current.host.open(current.id).pendingRequest,
              request.data["request"]?.string != "question" else { return }
        var approval: [String: JSONValue] = ["decision": "allow"]
        if request.data["request"]?.string == "plan",
           let options = PlanApproval.options(for: current.conversation, on: current.host) {
            approval["permissionMode"] = .string(options.chosen)
        }
        let host = current.host
        Task {
            do { try await host.respond(to: request.id, .object(approval)) } catch { lastError = error.localizedDescription }
        }
    }
}
