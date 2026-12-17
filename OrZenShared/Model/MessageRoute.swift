import OrZenKit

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
