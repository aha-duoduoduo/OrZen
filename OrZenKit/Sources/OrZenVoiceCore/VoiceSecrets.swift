import Foundation

/// Outcome of reading a secret so callers can distinguish "not stored" from "Keychain read error".
public enum VoiceSecretRead: Sendable, Equatable {
    case value(String)
    case missing
    case failed
}

/// Where voice secrets are kept: the Keychain in the apps, memory in tests.
public protocol VoiceSecretStore: Sendable {
    func readSecret(_ account: String) -> VoiceSecretRead
    func write(_ value: String, for account: String) -> Bool
    @discardableResult
    func remove(_ account: String) -> Bool
    func accounts() -> [String]
}

public extension VoiceSecretStore {
    func read(_ account: String) -> String? {
        if case .value(let text) = readSecret(account) { return text }
        return nil
    }
}

/// A voice setting that could not be kept.
public enum VoiceSettingsError: Error, Sendable, Equatable {
    /// The list of custom services is there but cannot be read; nothing of it is touched.
    case listUnreadable
    case notSaved
}

/// The OpenAI-format service's keys, one per normalized transcription endpoint, so a key typed
/// for one service never goes to another when the user changes the address.
public final class VoiceOpenAIKeys: @unchecked Sendable {
    private static let legacyAccount = "openai.apiKey"
    private static let scopedPrefix = "openai.apiKey|"
    public static let defaultLegacyOwnerKey = "orzen.voice.openai.legacyKeyOwner"

    private let secrets: any VoiceSecretStore
    private let defaults: UserDefaults
    private let legacyOwnerKey: String
    private let lock = NSLock()

    public init(
        secrets: any VoiceSecretStore,
        defaults: UserDefaults = .standard,
        legacyOwnerKey: String = defaultLegacyOwnerKey
    ) {
        self.secrets = secrets
        self.defaults = defaults
        self.legacyOwnerKey = legacyOwnerKey
    }

    /// Persistently records which endpoint owns any pre-upgrade `openai.apiKey` before the saved
    /// address changes, so a failed migration write can never migrate that key to a newer address
    /// after restart.
    public func bindLegacyOwner(for baseURL: String) {
        lock.withLock {
            guard defaults.string(forKey: legacyOwnerKey) == nil else { return }
            if secrets.accounts().contains(where: { $0.hasPrefix(Self.scopedPrefix) }) {
                defaults.set("", forKey: legacyOwnerKey)
                return
            }
            switch secrets.readSecret(Self.legacyAccount) {
            case .missing:
                defaults.set("", forKey: legacyOwnerKey)
            case .value(let raw) where raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty:
                if secrets.remove(Self.legacyAccount) {
                    defaults.set("", forKey: legacyOwnerKey)
                }
            case .value, .failed:
                defaults.set(Self.account(for: baseURL), forKey: legacyOwnerKey)
            }
        }
    }

    public func keyState(for baseURL: String) -> VoiceSecretRead {
        lock.withLock {
            readStateLocked(account: Self.account(for: baseURL))
        }
    }

    public func key(for baseURL: String) -> String {
        if case .value(let text) = keyState(for: baseURL) { return text }
        return ""
    }

    public func setKey(_ key: String, for baseURL: String) throws {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        try lock.withLock {
            let account = Self.account(for: baseURL)
            let existing = readStateLocked(account: account)
            if case .value(let current) = existing, trimmed == current { return }
            if case .missing = existing, trimmed.isEmpty { return }
            if trimmed.isEmpty {
                if shouldClearLegacyLocked(for: account) {
                    guard secrets.remove(Self.legacyAccount) else { throw VoiceSettingsError.notSaved }
                    defaults.set("", forKey: legacyOwnerKey)
                }
                guard secrets.remove(account) else { throw VoiceSettingsError.notSaved }
            } else {
                guard secrets.write(trimmed, for: account) else { throw VoiceSettingsError.notSaved }
                if shouldClearLegacyLocked(for: account), secrets.remove(Self.legacyAccount) {
                    defaults.set("", forKey: legacyOwnerKey)
                }
            }
        }
    }

    private func readStateLocked(account: String) -> VoiceSecretRead {
        switch secrets.readSecret(account) {
        case .value(let stored) where !stored.isEmpty:
            return .value(stored)
        case .failed:
            return .failed
        case .value, .missing:
            break
        }
        let legacyState = secrets.readSecret(Self.legacyAccount)
        guard case .value(let rawLegacy) = legacyState else {
            if case .failed = legacyState { return .failed }
            if defaults.string(forKey: legacyOwnerKey) == nil {
                defaults.set("", forKey: legacyOwnerKey)
            }
            return .missing
        }
        let legacy = rawLegacy.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !legacy.isEmpty else {
            if secrets.remove(Self.legacyAccount) {
                defaults.set("", forKey: legacyOwnerKey)
            }
            return .missing
        }
        let owner: String
        if let savedOwner = defaults.string(forKey: legacyOwnerKey) {
            owner = savedOwner
        } else if secrets.accounts().contains(where: { $0.hasPrefix(Self.scopedPrefix) }) {
            defaults.set("", forKey: legacyOwnerKey)
            return .missing
        } else {
            defaults.set(account, forKey: legacyOwnerKey)
            owner = account
        }
        guard owner == account else { return .missing }
        if secrets.write(legacy, for: account), secrets.remove(Self.legacyAccount) {
            defaults.set("", forKey: legacyOwnerKey)
        }
        return .value(legacy)
    }

    private func shouldClearLegacyLocked(for account: String) -> Bool {
        if case .missing = secrets.readSecret(Self.legacyAccount) { return false }
        if let savedOwner = defaults.string(forKey: legacyOwnerKey) {
            return savedOwner == account
        }
        return !secrets.accounts().contains(where: { $0.hasPrefix(Self.scopedPrefix) && $0 != account })
    }

    static func account(for baseURL: String) -> String {
        let raw = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let effective = raw.isEmpty ? VoiceOpenAIConfig.defaultBaseURL : raw
        guard let url = VoiceOpenAIConfig(baseURL: effective).transcriptionURL(),
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = parts.scheme?.lowercased(),
              let host = parts.host?.lowercased(), !host.isEmpty else {
            return scopedPrefix + effective
        }
        parts.scheme = scheme
        parts.host = host
        if (scheme == "https" && parts.port == 443) || (scheme == "http" && parts.port == 80) {
            parts.port = nil
        }
        parts.fragment = nil
        return scopedPrefix + (parts.string ?? effective)
    }
}
