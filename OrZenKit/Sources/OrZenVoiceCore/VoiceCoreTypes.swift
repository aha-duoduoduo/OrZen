import Foundation

public enum VoiceServiceMode: String, CaseIterable, Sendable, Identifiable {
    case builtIn = "builtin"
    case openAI = "openai"
    case custom = "custom"

    public var id: String { rawValue }
}

public enum VoiceEvent: Sendable, Equatable {
    case status(String)
    case partial(String)
    case final(String)
    case failure(String)
    case full

    public typealias Handler = @MainActor @Sendable (VoiceEvent) -> Void
}

public protocol VoiceRecognition: AnyObject, Sendable {
    func push(_ samples: UnsafePointer<Float>, count: Int)
    func finish()
    /// Cancelled: stop work and drop any remaining words.
    func cancel()
}

public extension VoiceRecognition {
    func cancel() { finish() }
}

public enum VoiceAudioFormat: String, Codable, Sendable, Equatable {
    case pcm
    case opus
    case wav
}

public struct VoiceAudioSpec: Codable, Sendable, Equatable {
    public var format: VoiceAudioFormat
    public var sampleRate: Int
    public var frameMs: Int
    public var chunkFrames: Int
    public var leadSilenceMs: Int
    public var bitrate: Int

    public init(
        format: VoiceAudioFormat = .pcm,
        sampleRate: Int = 16_000,
        frameMs: Int = 20,
        chunkFrames: Int = 5,
        leadSilenceMs: Int = 0,
        bitrate: Int = 32_000
    ) {
        self.format = format
        self.sampleRate = sampleRate
        self.frameMs = frameMs
        self.chunkFrames = max(1, chunkFrames)
        self.leadSilenceMs = max(0, leadSilenceMs)
        self.bitrate = max(6_000, min(128_000, bitrate))
    }

    public var samplesPerFrame: Int { max(1, sampleRate * frameMs / 1_000) }
}

public enum VoiceFieldType: String, Codable, Sendable, Equatable {
    case text
    case secret
    case choice
    case boolean
}

public struct VoiceFieldChoice: Codable, Sendable, Equatable, Identifiable {
    public var value: String
    public var label: String
    public var id: String { value }

    public init(value: String, label: String) {
        self.value = value
        self.label = label
    }
}

public struct VoiceFieldSpec: Codable, Sendable, Equatable, Identifiable {
    public var key: String
    public var label: String
    public var type: VoiceFieldType
    public var required: Bool
    public var placeholder: String?
    public var defaultValue: String?
    public var choices: [VoiceFieldChoice]

    public var id: String { key }

    public init(
        key: String,
        label: String,
        type: VoiceFieldType = .text,
        required: Bool = false,
        placeholder: String? = nil,
        defaultValue: String? = nil,
        choices: [VoiceFieldChoice] = []
    ) {
        self.key = key
        self.label = label
        self.type = type
        self.required = required
        self.placeholder = placeholder
        self.defaultValue = defaultValue
        self.choices = choices
    }
}

public enum VoiceModelExtractFormat: String, Codable, Sendable, Equatable {
    case none
    case zip
    case tarGz = "tar.gz"
    case tarBz2 = "tar.bz2"
}

public struct VoiceModelAssetSpec: Codable, Sendable, Equatable, Identifiable {
    public var id: String
    public var name: String
    public var url: String
    public var sha256: String?
    public var md5: String?
    public var size: Int64?
    public var extract: VoiceModelExtractFormat
    public var destination: String?

    public init(
        id: String,
        name: String,
        url: String,
        sha256: String? = nil,
        md5: String? = nil,
        size: Int64? = nil,
        extract: VoiceModelExtractFormat = .none,
        destination: String? = nil
    ) {
        self.id = id
        self.name = name
        self.url = url
        self.sha256 = sha256
        self.md5 = md5
        self.size = size
        self.extract = extract
        self.destination = destination
    }

    public var resolvedDestination: String {
        let trimmed = (destination ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? id : trimmed
    }
}

public struct VoiceCustomManifest: Codable, Sendable, Equatable {
    public var name: String
    public var fields: [VoiceFieldSpec]
    public var audio: VoiceAudioSpec
    public var keepAlive: Bool
    public var models: [VoiceModelAssetSpec]
    public var hasPrepare: Bool
    public var prepareDigest: String?

    public init(
        name: String,
        fields: [VoiceFieldSpec] = [],
        audio: VoiceAudioSpec = VoiceAudioSpec(),
        keepAlive: Bool = true,
        models: [VoiceModelAssetSpec] = [],
        hasPrepare: Bool = false,
        prepareDigest: String? = nil
    ) {
        self.name = name
        self.fields = fields
        self.audio = audio
        self.keepAlive = keepAlive
        self.models = models
        self.hasPrepare = hasPrepare
        self.prepareDigest = prepareDigest
    }

    private enum CodingKeys: String, CodingKey {
        case name, fields, audio, keepAlive, models, hasPrepare, prepareDigest
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        fields = try c.decodeIfPresent([VoiceFieldSpec].self, forKey: .fields) ?? []
        audio = try c.decodeIfPresent(VoiceAudioSpec.self, forKey: .audio) ?? VoiceAudioSpec()
        keepAlive = try c.decodeIfPresent(Bool.self, forKey: .keepAlive) ?? true
        models = try c.decodeIfPresent([VoiceModelAssetSpec].self, forKey: .models) ?? []
        hasPrepare = try c.decodeIfPresent(Bool.self, forKey: .hasPrepare) ?? false
        prepareDigest = try c.decodeIfPresent(String.self, forKey: .prepareDigest)
    }
}

public struct VoiceOpenAIConfig: Sendable, Equatable {
    public static let defaultBaseURL = "https://api.openai.com/v1"
    public static let defaultModel = "gpt-4o-mini-transcribe"

    public var baseURL: String
    public var apiKey: String
    public var model: String
    public var language: String

    public init(
        baseURL: String = "",
        apiKey: String = "",
        model: String = "",
        language: String = ""
    ) {
        self.baseURL = baseURL
        self.apiKey = apiKey
        self.model = model
        self.language = language
    }

    public func transcriptionURL() -> URL? {
        let raw = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let effective = raw.isEmpty ? Self.defaultBaseURL : raw
        guard var components = URLComponents(string: effective),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              !(components.host ?? "").isEmpty else { return nil }
        var path = components.path
        while path.hasSuffix("/") { path.removeLast() }
        if !path.hasSuffix("/audio/transcriptions") {
            path += "/audio/transcriptions"
        }
        components.path = path
        return components.url
    }

    public var resolvedModel: String {
        let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? Self.defaultModel : trimmed
    }

    public var resolvedLanguage: String? {
        let trimmed = language.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    public var usesDefaultHost: Bool {
        let raw = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return true }
        return URL(string: raw)?.host?.lowercased() == "api.openai.com"
    }
}

public protocol VoiceStateStore: Sendable {
    func read(_ key: String) -> String?
    func write(_ value: String, for key: String)
    func remove(_ key: String)
    func removeAll()
}

public final class VoiceFileStateStore: VoiceStateStore, @unchecked Sendable {
    private let lock = NSLock()
    private let fileURL: URL
    private var cache: [String: String]?

    public init(fileURL: URL) {
        self.fileURL = fileURL
    }

    public func read(_ key: String) -> String? {
        lock.withLock {
            loadIfNeeded()[key]
        }
    }

    public func write(_ value: String, for key: String) {
        lock.withLock {
            var dict = loadIfNeeded()
            dict[key] = value
            cache = dict
            saveLocked(dict)
        }
    }

    public func remove(_ key: String) {
        lock.withLock {
            var dict = loadIfNeeded()
            dict.removeValue(forKey: key)
            cache = dict
            saveLocked(dict)
        }
    }

    public func removeAll() {
        lock.withLock {
            cache = [:]
            try? FileManager.default.removeItem(at: fileURL)
        }
    }

    private func loadIfNeeded() -> [String: String] {
        if let cache { return cache }
        guard let data = try? Data(contentsOf: fileURL),
              let dict = try? JSONDecoder().decode([String: String].self, from: data) else {
            cache = [:]
            return [:]
        }
        cache = dict
        return dict
    }

    private func saveLocked(_ dict: [String: String]) {
        do {
            try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            let data = try JSONEncoder().encode(dict)
            try data.write(to: fileURL, options: .atomic)
        } catch {
        }
    }
}

public struct VoiceServiceError: Error, LocalizedError, Sendable, Equatable {
    public var message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}
