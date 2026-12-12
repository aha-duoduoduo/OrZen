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
        /// Nothing heard of it for `HostModel.updateSilence`: away, or back without it. The Host
        /// that answers later with its outcome still says how it ended.
        case unconfirmed
    }

    var id: String
    var phase: Phase

    var isOver: Bool {
        switch phase {
        case .done, .failed, .unconfirmed: true
        case .staging, .switching: false
        }
    }
}

extension HostModel {
    /// How long an update goes without word of it before it is no longer waited for, so 全部更新
    /// goes on to this Mac's Host. A Host that switches is away for seconds; a minute or more
    /// means it lost its network, was shut down, or came back with no word of this update.
    static let updateSilence: Duration = .seconds(180)

    /// Connected to a Host older than the app: some of what the app asks of it is not there.
    var needsUpdate: Bool { isConnected && !HostMethods.missing(from: connection.hello?.methods ?? []).isEmpty }

    /// The Host runs under its launcher with a source to update from.
    var canUpdate: Bool { isConnected && connection.hello?.updates == true }

    /// The commit the running Host was built from, as its version names it:
    /// “2.0.0 (ece6d214, 2026-12-03)” runs ece6d214.
    var runningCommit: String? {
        guard let version = hostVersion, let open = version.firstIndex(of: "(") else { return nil }
        let inside = version[version.index(after: open)...]
        return inside.prefix { $0 != "," && $0 != ")" }.trimmingCharacters(in: .whitespaces)
    }

    private var runningDate: String? {
        guard let version = hostVersion, let comma = version.lastIndex(of: ",") else { return nil }
        return version[version.index(after: comma)...].trimmingCharacters(in: CharacterSet(charactersIn: " )"))
    }

    /// Installed by the OrZen on its Mac, whose copy is all an update of it brings. A Host older
    /// than 2026-12-12 does not say when its source is a checkout, and passes for one of these.
    var updatesWithItsApp: Bool { connection.hello?.host.platform == "darwin" && latestSource?.checkout != true }

    /// The Host can update and runs another version than `latest`, the one an update brings. One
    /// whose version names no commit is behind too: a server installed by the one-line command
    /// before 2026-12-09 runs “2.0.0-dev”, and an update is what gives it one. Another Mac whose
    /// OrZen was updated before this one's is ahead.
    func isBehind(_ latest: SourceCommit?) -> Bool {
        guard canUpdate, let latest, runningCommit != latest.commit else { return false }
        if updatesWithItsApp, let runningDate, runningDate > latest.date { return false }
        return true
    }

    /// Behind, and an update would put the same version in again: the OrZen on its Mac has to be
    /// updated first. A Host older than 2026-12-03 does not say where its source is; it shows once
    /// an update of it ended on the version it had.
    func waitsForItsApp(_ latest: SourceCommit?) -> Bool {
        guard updatesWithItsApp, isBehind(latest) else { return false }
        if let latestSource { return latestSource.commit == runningCommit }
        if case .done(let outcome) = update?.phase { return outcome.broughtNothing }
        return connection.hello?.update?.broughtNothing ?? false
    }

    /// Asks the Host again where its source is, as someone checks for updates.
    func refreshLatest() async {
        guard isConnected, offers("host.latest"), let result: LatestResult = try? await connection.request("host.latest") else { return }
        if latestSource != result.latest { latestSource = result.latest }
    }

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
        guard let update, !update.isOver || update.phase == .unconfirmed, let outcome = hello.update, outcome.id == update.id else { return }
        self.update?.phase = .done(outcome)
    }

    /// Asks the Host where the update stands until it ends; while the Host is away it is switching.
    private func follow(_ id: String) async {
        let clock = ContinuousClock()
        var heard = clock.now
        while let update, update.id == id, !update.isOver {
            try? await Task.sleep(for: .seconds(1))
            if clock.now - heard > Self.updateSilence {
                self.update?.phase = .unconfirmed
                return
            }
            guard isConnected else {
                self.update?.phase = .switching
                continue
            }
            guard let status: UpdateStatus = try? await connection.request("host.updateStatus"), status.id == id else { continue }
            heard = clock.now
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
