import Foundation
import Observation
import OrZenKit

/// The settings the apps share through one Host (`preferences.get`, `preferences.set`): names
/// given to projects, what a new conversation starts with, which usage rings show. Each is changed here at once, then on the Host, and remembered on this device for the
/// window to have before the Host answers. Another device's changes come by `keep`.
@MainActor @Observable
final class HostPreferences {
    /// Names given to project folders on any device.
    private(set) var projectNames: [String: String]
    /// What a new conversation here starts with, set in the settings.
    private(set) var newConversationDefaults: NewConversationDefaults
    /// Which agents' usage rings show and in what order, as this Host keeps it; the app takes the
    /// newest of its machines' (`AppModel.limitsDisplay`).
    private(set) var limitsDisplay: LimitsDisplay?
    /// Which harnesses show in the composer's picker on this machine (at most four); nil uses the default.
    private(set) var composerHarnesses: [String]?
    @ObservationIgnored private let hostKey: String
    @ObservationIgnored private let connection: HostConnection
    /// A change the Host did not take, after the settings were put back.
    @ObservationIgnored var onFailure: ((Error) -> Void)?

    init(hostKey: String, connection: HostConnection) {
        self.hostKey = hostKey
        self.connection = connection
        projectNames = UserDefaults.standard.dictionary(forKey: "projectNames|\(hostKey)") as? [String: String] ?? [:]
        newConversationDefaults = UserDefaults.standard.data(forKey: "newConversationDefaults|\(hostKey)")
            .flatMap { try? JSONDecoder().decode(NewConversationDefaults.self, from: $0) } ?? .init()
        limitsDisplay = UserDefaults.standard.data(forKey: "limitsDisplay|\(hostKey)").flatMap { try? JSONDecoder().decode(LimitsDisplay.self, from: $0) }
        composerHarnesses = UserDefaults.standard.stringArray(forKey: "composerHarnesses|\(hostKey)")
    }

    private func offers(_ method: String) -> Bool { connection.hello?.methods.contains(method) ?? false }

    /// Names a project for every device that reaches this machine; an empty name, or the folder's
    /// own, gives it back the folder's.
    func renameProject(_ cwd: String, to next: String) {
        let trimmed = next.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = trimmed.isEmpty || trimmed == URL(fileURLWithPath: cwd).lastPathComponent ? nil : trimmed
        guard projectNames[cwd] != name else { return }
        changePreferences([.set(["projectNames", cwd], name)]) { $0.projectNames[cwd] = name }
    }

    /// Changes what a new conversation here starts with, for every device.
    func changeNewConversationDefaults(_ change: (inout NewConversationDefaults) -> Void) {
        var next = newConversationDefaults
        change(&next)
        changePreferences(next.changes(from: newConversationDefaults)) { $0.newConversation = next }
    }

    /// Changes which harnesses show in this machine's composer picker, for every device.
    func setComposerHarnesses(_ ids: [String]?) {
        guard ids != composerHarnesses else { return }
        changePreferences([.set(["composerHarnesses"], list: ids)]) { $0.composerHarnesses = ids }
    }

    /// Changes the settings the apps share: here at once, then on the Host one setting at a time,
    /// against what it keeps then, so what another device changed meanwhile stays. One the Host
    /// does not take brings back its settings, or these as they were when it cannot be reached,
    /// and says why.
    private func changePreferences(_ changes: [PreferenceChange], here: (inout SharedPreferences) -> Void) {
        guard !changes.isEmpty else { return }
        let before = SharedPreferences(projectNames: projectNames, newConversation: newConversationDefaults,
                                       limitsDisplay: limitsDisplay, composerHarnesses: composerHarnesses)
        var mine = before
        here(&mine)
        keep(mine)
        Task {
            do {
                for change in changes {
                    let kept: SharedPreferences = try await connection.request("preferences.change", change.params)
                    keep(kept)
                }
            } catch {
                keep((try? await connection.request("preferences.get")) ?? before)
                onFailure?(error)
            }
        }
    }

    private func keepDefaults(_ defaults: NewConversationDefaults) {
        guard defaults != newConversationDefaults else { return }
        newConversationDefaults = defaults
        UserDefaults.standard.set(try? JSONEncoder().encode(defaults), forKey: "newConversationDefaults|\(hostKey)")
    }

    /// Which usage rings show, here at once and on the Host, for every device.
    func shareLimitsDisplay(_ display: LimitsDisplay) {
        keepLimitsDisplay(display)
        guard offers("preferences.set"), let data = try? JSONEncoder().encode(display), let value = try? JSONDecoder().decode(JSONValue.self, from: data) else { return }
        Task { try? await connection.send("preferences.set", ["values": .object(["limitsDisplay": value])]) }
    }

    private func keepLimitsDisplay(_ display: LimitsDisplay) {
        guard display != limitsDisplay else { return }
        limitsDisplay = display
        UserDefaults.standard.set(try? JSONEncoder().encode(display), forKey: "limitsDisplay|\(hostKey)")
    }

    private func keepComposerHarnesses(_ ids: [String]?) {
        guard ids != composerHarnesses else { return }
        composerHarnesses = ids
        if let ids {
            UserDefaults.standard.set(ids, forKey: "composerHarnesses|\(hostKey)")
        } else {
            UserDefaults.standard.removeObject(forKey: "composerHarnesses|\(hostKey)")
        }
    }

    /// The settings the apps share, as the Host keeps them.
    func refresh() {
        guard offers("preferences.get") else { return }
        Task {
            guard let shared: SharedPreferences = try? await connection.request("preferences.get") else { return }
            keep(shared)
        }
    }

    /// Shows the shared settings and remembers them, for the list to have them before the Host answers.
    func keep(_ shared: SharedPreferences) {
        keepDefaults(shared.newConversation)
        if let display = shared.limitsDisplay { keepLimitsDisplay(display) }
        keepComposerHarnesses(shared.composerHarnesses)
        if shared.projectNames != projectNames {
            projectNames = shared.projectNames
            UserDefaults.standard.set(projectNames, forKey: "projectNames|\(hostKey)")
        }
    }
}
