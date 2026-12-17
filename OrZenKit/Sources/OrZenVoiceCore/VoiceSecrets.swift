import Foundation

public enum VoiceSecretRead: Sendable, Equatable {
    case value(String)
    case missing
    case failed
}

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

public enum VoiceSettingsError: Error, Sendable, Equatable {
    /// The list of custom services is there but cannot be read; nothing of it is touched.
    case listUnreadable
    case notSaved
}

/// The OpenAI-format service's keys, one per normalized transcription endpoint, so a key typed
/// for one service never goes to another when the user changes the address.
public final class VoiceOpenAIKeys: @unchecked Sendable {
    private static let scopedPrefix = "openai.apiKey|"

    private let secrets: any VoiceSecretStore
    private let lock = NSLock()

    public init(secrets: any VoiceSecretStore) {
        self.secrets = secrets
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
                guard secrets.remove(account) else { throw VoiceSettingsError.notSaved }
            } else {
                guard secrets.write(trimmed, for: account) else { throw VoiceSettingsError.notSaved }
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
            return .missing
        }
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
