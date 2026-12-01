import Foundation

/// This device's voice input settings, kept in its defaults: the Mac and the phone each choose.
enum VoicePreferences {
    static let sendsKey = "orzen.voice.sends"
    static let machineKey = "orzen.voice.machine"
    static let pluginKey = "orzen.voice.plugin"

    /// The words are sent once spoken, rather than left in the field. Off unless chosen.
    static var sends: Bool { UserDefaults.standard.bool(forKey: sendsKey) }

    /// The machine whose Host recognizes, by its id: the first machine (on the Mac, itself) unless chosen.
    static var machine: String? { UserDefaults.standard.string(forKey: machineKey) }

    /// The plugin on it, by name: its first unless chosen.
    static var plugin: String? { UserDefaults.standard.string(forKey: pluginKey) }
}
