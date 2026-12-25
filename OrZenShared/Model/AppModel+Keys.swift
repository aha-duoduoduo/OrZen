import OrZenKit

/// What the keys of a keyboard do on both the Mac and the iPad.
extension AppModel {
    /// The conversations as the list shows them, top to bottom: the order ⌃⇥ walks.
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

    /// The request ⌘↩ allows: the conversation's first waiting one, which its card shows. A question
    /// is answered, never allowed.
    func allowableRequest(in conversation: String, on host: HostModel) -> Item? {
        guard let request = host.open(conversation).pendingRequest, request.data["request"]?.string != "question" else { return nil }
        return request
    }

    func allow(_ request: Item, in conversation: String, on host: HostModel) {
        var approval: [String: JSONValue] = ["decision": "allow"]
        if request.data["request"]?.string == "plan", let options = PlanApproval.options(for: host.conversations[conversation], on: host) {
            approval["permissionMode"] = .string(options.chosen)
        }
        Task {
            do { try await host.respond(to: request.id, .object(approval)) } catch { lastError = error.localizedDescription }
        }
    }
}
