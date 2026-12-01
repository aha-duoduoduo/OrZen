import Foundation
import OrZenKit

/// An update of a machine's Host this app asked for, until it ends: the Host stages the new
/// version and asks its launcher to switch, the connection drops while it does, and the Host that
/// answers again says how the update ended. A version that changes only extensions the Host takes
/// on while it runs, and says so itself.
struct HostUpdate: Equatable {
    enum Phase: Equatable {
        case staging(step: String?)
        case switching
        case done(UpdateOutcome)
        case failed(String)
    }

    var id: String
    var phase: Phase

    var isOver: Bool {
        switch phase {
        case .done, .failed: true
        case .staging, .switching: false
        }
    }
}

extension HostModel {
    /// The Host runs under its launcher with a source to update from.
    var canUpdate: Bool { isConnected && connection.hello?.updates == true }

    /// Starts the update; the task ends with it.
    @discardableResult func updateHost() -> Task<Void, Never>? {
        guard canUpdate, update.map(\.isOver) ?? true else { return nil }
        return Task {
            do {
                let started: UpdateStarted = try await connection.request("host.update")
                update = HostUpdate(id: started.id, phase: .staging(step: nil))
                await follow(started.id)
            } catch {
                update = HostUpdate(id: "", phase: .failed(error.localizedDescription))
            }
        }
    }

    /// The Host that answers after a restart says how the update ended.
    func noteUpdate(_ hello: HelloResult) {
        guard let update, !update.isOver, let outcome = hello.update, outcome.id == update.id else { return }
        self.update?.phase = .done(outcome)
    }

    /// Asks the Host where the update stands until it ends; while the Host is away it is switching.
    private func follow(_ id: String) async {
        while let update, update.id == id, !update.isOver {
            try? await Task.sleep(for: .seconds(1))
            guard isConnected else {
                self.update?.phase = .switching
                continue
            }
            guard let status: UpdateStatus = try? await connection.request("host.updateStatus"), status.id == id else { continue }
            switch status.status {
            case "staging": self.update?.phase = .staging(step: status.step)
            case "switching": self.update?.phase = .switching
            case "done": if let outcome = status.outcome { self.update?.phase = .done(outcome) }
            case "failed": self.update?.phase = .failed(status.error ?? "")
            default: break
            }
        }
    }
}

private struct UpdateStarted: Decodable { var id: String }
