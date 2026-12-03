import OrZenKit

extension AppModel {
    var canLeaveGroup: Bool { !machines.isEmpty || Owner.key != nil }

    /// Clients already use the new membership. Give connected former hosts a brief chance to revoke
    /// the old device, then disconnect them even when they close before answering.
    static func closePreviousHosts(_ hosts: [HostModel], revocation: JSONValue?) {
        for host in hosts {
            host.onMachines = nil
            host.onName = nil
            host.onConversationChanged = nil
            host.onTransferred = nil
            host.onFailure = nil
            host.onStatusChange = nil
            if let revocation, host.isConnected {
                Task {
                    try? await host.connection.send("machines.revoke", ["revocation": revocation], timeout: .seconds(3))
                    host.stop()
                }
            } else {
                host.stop()
            }
        }
    }
}
