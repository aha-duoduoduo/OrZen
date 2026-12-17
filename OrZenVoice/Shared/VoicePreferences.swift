import Foundation
import OrZenVoiceCore

enum VoicePreferences {
    static let sendsKey = "orzen.voice.sends"
    static let modeKey = "orzen.voice.mode"
    static let openAIBaseURLKey = "orzen.voice.openai.baseURL"
    static let openAIModelKey = "orzen.voice.openai.model"
    static let openAILanguageKey = "orzen.voice.openai.language"

    /// The words are sent once spoken, rather than left in the field. Off unless chosen.
    static var sends: Bool { UserDefaults.standard.bool(forKey: sendsKey) }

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

    static var openAIBaseURL: String {
        get { UserDefaults.standard.string(forKey: openAIBaseURLKey) ?? "" }
        set { UserDefaults.standard.set(newValue.trimmingCharacters(in: .whitespacesAndNewlines), forKey: openAIBaseURLKey) }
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

    static var openAIAPIKey: String { openAIKeys.key(for: openAIBaseURL) }

    static var openAIAPIKeyState: VoiceSecretRead { openAIKeys.keyState(for: openAIBaseURL) }

    static func setOpenAIAPIKey(_ key: String) throws {
        try openAIKeys.setKey(key, for: openAIBaseURL)
    }

    static var openAIConfig: VoiceOpenAIConfig {
        VoiceOpenAIConfig(baseURL: openAIBaseURL, apiKey: openAIAPIKey, model: openAIModel, language: openAILanguage)
    }

    static let custom: VoiceServiceRegistry = {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return VoiceServiceRegistry(
            folder: base.appendingPathComponent("\(Identity.appFolder)/Voice", isDirectory: true),
            secrets: Keychain.voice
        )
    }()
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
