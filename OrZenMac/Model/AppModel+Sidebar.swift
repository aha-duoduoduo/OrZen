import Foundation
import OrZenKit

extension AppModel {
    func selectConversation(number: Int) {
        let list = listed
        guard number >= 1, number <= list.count else { return }
        open(list[number - 1])
    }

    func allowPendingRequest() {
        guard let current, let request = allowableRequest(in: current.id, on: current.host) else { return }
        allow(request, in: current.id, on: current.host)
    }
}
