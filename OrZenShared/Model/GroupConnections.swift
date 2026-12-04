import OrZenKit

extension AppModel {
    var canLeaveGroup: Bool { !machines.isEmpty || Owner.key != nil }

    /// Takes a client or host out of the owner's devices at each of `hosts` connected, in order;
    /// they pass it on. The hosts that took it; throws why when none did.
    @discardableResult
    func revoke(_ id: String, at hosts: [HostModel]) async throws -> [HostModel] {
        guard let revocation = try Owner.revocation(of: id) else { return [] }
        var taken: [HostModel] = []
        var failure: Error = HostErrorBody(code: "offline", message: String(localized: "没有连上的主机"))
        for host in hosts where host.isConnected {
            do {
                let _: JSONValue? = try await host.request("machines.revoke", ["revocation": revocation])
                taken.append(host)
            } catch let error as HostErrorBody where error.code == "invalid" {
                // The Host's answer to one it already has, as when a request that timed out here
                // reached it after all; signed with the owner's key, it is not one it cannot verify.
                taken.append(host)
            } catch {
                failure = error
            }
        }
        if taken.isEmpty { throw failure }
        return taken
    }

    /// A host removed here while no other took it: the host that connected takes it now, or
    /// already has (`state`, what it said of itself).
    func passOnRevokedHosts(to host: HostModel, _ state: MachineState) {
        for hostId in Owner.revokingHosts where hostId != state.hostId {
            if state.revoked?.contains(hostId) == true {
                Owner.revokedHost(hostId)
                continue
            }
            Task {
                if (try? await revoke(hostId, at: [host])) != nil { Owner.revokedHost(hostId) }
            }
        }
    }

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
