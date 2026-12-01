import Foundation
import OrZenKit

/// Moving through the conversations as the sidebar lists them.
extension AppModel {
    /// The conversations as the sidebar lists them, top to bottom, those in closed groups and
    /// folded days left out; a folded group's half-shown one too, so moving down goes on into the
    /// rest, each shown as it is opened.
    var listed: [Selection] {
        SidebarRow.rows(self).compactMap { row in
            switch row {
            case .conversation(let host, let id, _, _), .more(_, let host, let id, _): .conversation(host: host, id: id)
            default: nil
            }
        }
    }

    /// The next or previous conversation in the sidebar, round from the end to the start.
    func selectConversation(offset: Int) {
        let list = listed
        guard !list.isEmpty else { return }
        let index = list.firstIndex(of: selection).map { ($0 + offset + list.count) % list.count } ?? (offset > 0 ? 0 : list.count - 1)
        open(list[index])
    }

    /// ⌘1 to ⌘9: the sidebar's first nine conversations.
    func selectConversation(number: Int) {
        let list = listed
        guard number >= 1, number <= list.count else { return }
        open(list[number - 1])
    }
}

extension AppModel {
    /// ⌘↩: allows the first request waiting in the open conversation; a plan, in the mode chosen for it.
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
