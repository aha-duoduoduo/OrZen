import OrZenKit

/// Where a message written in a composer goes, the same on the Mac and the phone: in place of the
/// message being edited, the conversation going back to that turn first; as the answer to a request
/// waiting in the conversation, when it is words alone; else into the conversation, or a new one.
enum MessageRoute {
    case startOver(MessageTarget)
    case reply(Item)
    case send

    init(editing: MessageTarget?, text: String, files: [String], waiting request: Item?) {
        if let editing {
            self = .startOver(editing)
        } else if files.isEmpty, !text.isEmpty, let request {
            self = .reply(request)
        } else {
            self = .send
        }
    }
}
