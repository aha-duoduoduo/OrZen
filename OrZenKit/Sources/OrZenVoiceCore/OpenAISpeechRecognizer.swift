import Foundation

/// Standard OpenAI-compatible audio transcription session (`POST /audio/transcriptions` with
/// multipart/form-data WAV upload). Works with OpenAI, Groq, Fish Audio REST, local Whisper
/// servers, and any OpenAI-compatible gateway.
public final class OpenAISpeechSession: VoiceRecognition, @unchecked Sendable {
    private let endpoint: URL
    private let config: VoiceOpenAIConfig
    private let session: URLSession
    private let onEvent: VoiceEvent.Handler
    private let lock = NSLock()
    private var framer: VoiceAudioFramer?
    private var uploadTask: Task<Void, Never>?
    private var finished = false
    private var cancelled = false
    private var toldFull = false

    public init(
        sampleRate: Double,
        config: VoiceOpenAIConfig,
        session: URLSession = .shared,
        onEvent: @escaping VoiceEvent.Handler
    ) throws {
        guard let url = config.transcriptionURL() else {
            throw VoiceServiceError("接口地址格式不正确")
        }
        if config.usesDefaultHost, config.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            throw VoiceServiceError("请先填写密钥")
        }
        self.endpoint = url
        self.config = config
        self.session = session
        self.onEvent = onEvent
        self.framer = try VoiceAudioFramer(
            inputSampleRate: sampleRate,
            spec: VoiceAudioSpec(format: .wav, sampleRate: 16_000, frameMs: 20)
        )
    }

    public func push(_ samples: UnsafePointer<Float>, count: Int) {
        let full: Bool = lock.withLock {
            guard !finished, !cancelled, let framer else { return false }
            _ = try? framer.push(samples, count: count)
            guard framer.isFull, !toldFull else { return false }
            toldFull = true
            return true
        }
        if full { emit(.full) }
    }

    public func finish() {
        let wav: Data? = lock.withLock {
            guard !finished, !cancelled else { return nil }
            finished = true
            let result = try? framer?.flush().wav
            framer = nil
            return result ?? nil
        }
        guard let wav else { return }
        // Less than ~80 ms of audio (44-byte header + < 2560 bytes PCM): treat as empty utterance.
        if wav.count <= 44 + 2_560 {
            emit(.final(""))
            return
        }
        // Strongly capture self until upload settles so callers releasing the session on finish()
        // never drop the upload; clearing uploadTask breaks the cycle as soon as upload returns.
        let task = Task<Void, Never>.detached(priority: .userInitiated) {
            defer { self.lock.withLock { self.uploadTask = nil } }
            await self.upload(wav: wav)
        }
        lock.withLock { uploadTask = task }
    }

    public func cancel() {
        let task: Task<Void, Never>? = lock.withLock {
            cancelled = true
            finished = true
            framer = nil
            let t = uploadTask
            uploadTask = nil
            return t
        }
        task?.cancel()
    }

    private func upload(wav: Data) async {
        let boundary = "OrZenVoice-\(UUID().uuidString.replacingOccurrences(of: "-", with: ""))"
        let body = Self.multipartBody(
            boundary: boundary,
            wav: wav,
            model: config.resolvedModel,
            language: config.resolvedLanguage
        )

        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.timeoutInterval = 30
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        let key = config.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !key.isEmpty {
            request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
        }
        request.httpBody = body

        do {
            let (data, response) = try await session.data(for: request)
            guard !isCancelled else { return }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard (200..<300).contains(status) else {
                emit(.failure(Self.extractError(from: data, statusCode: status)))
                return
            }
            let text = try Self.extractText(from: data)
            emit(.final(text))
        } catch is CancellationError {
            // Cancelled.
        } catch let serviceError as VoiceServiceError {
            if !isCancelled {
                emit(.failure(serviceError.message))
            }
        } catch {
            if !isCancelled {
                emit(.failure(error.localizedDescription))
            }
        }
    }

    private var isCancelled: Bool { lock.withLock { cancelled } }

    private func emit(_ event: VoiceEvent) {
        guard !isCancelled else { return }
        let handler = onEvent
        DispatchQueue.main.async {
            MainActor.assumeIsolated { handler(event) }
        }
    }

    static func multipartBody(boundary: String, wav: Data, model: String, language: String?) -> Data {
        var body = Data(capacity: wav.count + 512)
        func appendField(name: String, value: String) {
            body.append(Data("--\(boundary)\r\n".utf8))
            body.append(Data("Content-Disposition: form-data; name=\"\(name)\"\r\n\r\n".utf8))
            body.append(Data("\(value)\r\n".utf8))
        }
        appendField(name: "model", value: model)
        appendField(name: "response_format", value: "json")
        if let language, !language.isEmpty {
            appendField(name: "language", value: language)
        }
        body.append(Data("--\(boundary)\r\n".utf8))
        body.append(Data("Content-Disposition: form-data; name=\"file\"; filename=\"audio.wav\"\r\n".utf8))
        body.append(Data("Content-Type: audio/wav\r\n\r\n".utf8))
        body.append(wav)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        return body
    }

    static func extractText(from data: Data) throws -> String {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw VoiceServiceError("服务返回格式不正确，请检查接口地址是否完整")
        }
        if let text = object["text"] as? String {
            return text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let error = object["error"] as? [String: Any], let message = error["message"] as? String, !message.isEmpty {
            throw VoiceServiceError(message)
        }
        if let message = object["message"] as? String, !message.isEmpty {
            throw VoiceServiceError(message)
        }
        if let detail = object["detail"] as? String, !detail.isEmpty {
            throw VoiceServiceError(detail)
        }
        throw VoiceServiceError("服务返回中缺少识别结果，请检查接口地址")
    }

    static func extractError(from data: Data, statusCode: Int) -> String {
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let error = object["error"] as? [String: Any], let message = error["message"] as? String, !message.isEmpty {
                return message
            }
            if let message = object["message"] as? String, !message.isEmpty {
                return message
            }
            if let detail = object["detail"] as? String, !detail.isEmpty {
                return detail
            }
        }
        return "服务返回错误（\(statusCode)）"
    }
}
