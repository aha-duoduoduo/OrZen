import Foundation
import Observation
import OrZenKit

/// The settings' choice of where this device's voice input is recognized: the machine, and the
/// plugin on it as that machine's Host lists them (`voice.plugins`).
@MainActor @Observable
final class VoiceSettingsModel {
    let app: AppModel
    private(set) var machine: String
    private(set) var plugin: String?
    /// The chosen machine's plugins; nil until it has said, or when it cannot be asked.
    private(set) var plugins: [String]?
    /// Where they go on that machine.
    private(set) var folder: String?

    init(app: AppModel) {
        self.app = app
        machine = HostVoice.machine(in: app)?.id ?? ""
        plugin = VoicePreferences.plugin
    }

    var hosts: [HostModel] { app.hosts }

    func choose(machine id: String) {
        guard id != machine else { return }
        machine = id
        UserDefaults.standard.set(id, forKey: VoicePreferences.machineKey)
        // Another machine's plugins are its own.
        choose(plugin: nil)
        plugins = nil
        folder = nil
    }

    func choose(plugin name: String?) {
        plugin = name
        UserDefaults.standard.set(name, forKey: VoicePreferences.pluginKey)
    }

    /// The plugin used: the chosen one while it is there, else the first.
    var chosenPlugin: String? {
        guard let plugins else { return plugin }
        return plugin.flatMap { plugins.contains($0) ? $0 : nil } ?? plugins.first
    }

    private struct Listed: Decodable, Sendable {
        var folder: String
        var plugins: [String]
    }

    func load() async {
        guard let host = app.host(machine) else { return }
        let listed: Listed? = try? await host.connection.request("voice.plugins")
        guard host.id == machine else { return }
        plugins = listed?.plugins ?? []
        folder = listed?.folder
    }
}
