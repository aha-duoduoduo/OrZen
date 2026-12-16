import Foundation
import OrZenVoiceCore

/// This device's voice input settings: mode (`builtIn` by default), OpenAI-compatible settings,
/// a list of user-imported custom services (each with isolated fields, Keychain secrets, storage,
/// and model directory), and send-on-release.
enum VoicePreferences {
    static let sendsKey = "orzen.voice.sends"
    static let modeKey = "orzen.voice.mode"
    static let openAIBaseURLKey = "orzen.voice.openai.baseURL"
    static let openAIModelKey = "orzen.voice.openai.model"
    static let openAILanguageKey = "orzen.voice.openai.language"

    /// The words are sent once spoken, rather than left in the field. Off unless chosen.
    static var sends: Bool { UserDefaults.standard.bool(forKey: sendsKey) }

    /// Selected recognition mode; defaults to Apple's on-device recognition when unset.
    static var mode: VoiceServiceMode {
        get {
            guard let raw = UserDefaults.standard.string(forKey: modeKey),
                  let parsed = VoiceServiceMode(rawValue: raw) else { return .builtIn }
            return parsed
        }
        set {
            UserDefaults.standard.set(newValue.rawValue, forKey: modeKey)
            VoiceCustomRuntime.shared.teardown(reason: String(localized: "语音识别设置已更改"))
            if newValue == .builtIn {
                AppleOnDeviceSpeech.prewarm()
            }
        }
    }

    // MARK: OpenAI Format

    static var openAIBaseURL: String {
        get { UserDefaults.standard.string(forKey: openAIBaseURLKey) ?? "" }
        set {
            let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
            let previous = UserDefaults.standard.string(forKey: openAIBaseURLKey) ?? ""
            if trimmed != previous {
                openAIKeys.bindLegacyOwner(for: previous)
            }
            UserDefaults.standard.set(trimmed, forKey: openAIBaseURLKey)
        }
    }

    static var openAIModel: String {
        get { UserDefaults.standard.string(forKey: openAIModelKey) ?? "" }
        set { UserDefaults.standard.set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: openAIModelKey) }
    }

    static var openAILanguage: String {
        get { UserDefaults.standard.string(forKey: openAILanguageKey) ?? "" }
        set { UserDefaults.standard.set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: openAILanguageKey) }
    }

    private static let openAIKeys = VoiceOpenAIKeys(secrets: Keychain.voice)

    /// The key kept for the address now set.
    static var openAIAPIKey: String { openAIKeys.key(for: openAIBaseURL) }

    static var openAIAPIKeyState: VoiceSecretRead { openAIKeys.keyState(for: openAIBaseURL) }

    static func setOpenAIAPIKey(_ key: String) throws {
        try openAIKeys.setKey(key, for: openAIBaseURL)
    }

    static var openAIConfig: VoiceOpenAIConfig {
        VoiceOpenAIConfig(baseURL: openAIBaseURL, apiKey: openAIAPIKey, model: openAIModel, language: openAILanguage)
    }

    // MARK: Custom Services

    /// The imported custom services, their folders and secrets.
    static let custom: VoiceServiceRegistry = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let registry = VoiceServiceRegistry(
            folder: base.appendingPathComponent("\(Identity.appFolder)/Voice", isDirectory: true),
            secrets: Keychain.voice
        )
        migrateSingleService(into: registry)
        return registry
    }()

    // Single-service keys of the 2026-12-15 builds, taken over once.
    private static let legacyCustomManifestKey = "orzen.voice.custom.manifest"
    private static let legacyCustomServiceIDKey = "orzen.voice.custom.serviceID"
    private static let legacyCustomFieldsKey = "orzen.voice.custom.fields"

    private static func migrateSingleService(into registry: VoiceServiceRegistry) {
        let defaults = UserDefaults.standard
        let fm = FileManager.default
        let legacyScript = registry.folder.appendingPathComponent("custom-service.js")
        let legacyState = registry.folder.appendingPathComponent("custom-state.json")
        guard let oldID = defaults.string(forKey: legacyCustomServiceIDKey), !oldID.isEmpty,
              let manifestData = defaults.data(forKey: legacyCustomManifestKey),
              let manifest = try? JSONDecoder().decode(VoiceCustomManifest.self, from: manifestData),
              fm.fileExists(atPath: legacyScript.path),
              !fm.fileExists(atPath: registry.listURL.path) else { return }
        let fields = defaults.dictionary(forKey: legacyCustomFieldsKey) as? [String: String] ?? [:]
        let migrated = VoiceCustomServiceRecord(id: VoiceServiceRegistry.sanitizedID(oldID), manifest: manifest, fields: fields)
        _ = try? registry.migrateLegacySingleService(
            record: migrated,
            legacyScript: legacyScript,
            legacyState: legacyState
        ) {
            let ud = UserDefaults.standard
            ud.removeObject(forKey: legacyCustomServiceIDKey)
            ud.removeObject(forKey: legacyCustomManifestKey)
            ud.removeObject(forKey: legacyCustomFieldsKey)
        }
    }
}

extension Keychain: VoiceSecretStore {
    func readSecret(_ account: String) -> VoiceSecretRead {
        switch readResult(account) {
        case .value(let text): .value(text)
        case .missing: .missing
        case .failed: .failed
        }
    }
}
