import AVFoundation
import Foundation
import Speech

/// Built-in default speech recognition using Apple's on-device `SpeechAnalyzer` framework
/// (`DictationTranscriber` with automatic punctuation, falling back to `SpeechTranscriber`).
public enum AppleOnDeviceSpeech {
    private final class PrewarmGate: @unchecked Sendable {
        private let lock = NSLock()
        private var inFlight = false
        func begin() -> Bool {
            lock.withLock {
                guard !inFlight else { return false }
                inFlight = true
                return true
            }
        }
        func end() { lock.withLock { inFlight = false } }
    }

    private static let prewarmGate = PrewarmGate()

    /// Proactively checks and prepares the on-device speech asset for the current locale.
    /// Deduplicates concurrent calls so app launch + composer press share one preparation check.
    public static func prewarm(locale: Locale? = nil) {
        guard prewarmGate.begin() else { return }
        Task.detached(priority: .utility) {
            defer { prewarmGate.end() }
            let target = locale ?? preferredLocale()
            if let supported = await DictationTranscriber.supportedLocale(equivalentTo: target) {
                let module = DictationTranscriber(locale: supported, preset: .progressiveShortDictation)
                if await AssetInventory.status(forModules: [module]) == .supported,
                   let request = try? await AssetInventory.assetInstallationRequest(supporting: [module]) {
                    try? await request.downloadAndInstall()
                }
            } else if SpeechTranscriber.isAvailable,
                      let supported = await SpeechTranscriber.supportedLocale(equivalentTo: target) {
                let module = SpeechTranscriber(locale: supported, preset: .progressiveTranscription)
                if await AssetInventory.status(forModules: [module]) == .supported,
                   let request = try? await AssetInventory.assetInstallationRequest(supporting: [module]) {
                    try? await request.downloadAndInstall()
                }
            }
        }
    }

    /// Resolves the user's preferred speech locale.
    static func preferredLocale() -> Locale {
        if let first = Locale.preferredLanguages.first, !first.isEmpty {
            return Locale(identifier: first)
        }
        return Locale.current
    }
}

/// One live on-device recognition utterance backed by `SpeechAnalyzer`.
public final class AppleSpeechSession: VoiceRecognition, @unchecked Sendable {
    private let inputSampleRate: Double
    private let locale: Locale
    private let onEvent: VoiceEvent.Handler

    private let lock = NSLock()
    /// Compact 16 kHz Int16 pre-ready buffer (32 KB/s) so long first-time utterances while the
    /// system downloads the on-device speech model never drop audio after 15 seconds.
    private let bufferResampler: VoiceResampler?
    private var bufferedPCM16: [Int16] = []
    private static let maxBufferedPCM16Samples = 16_000 * 600 // 10 minutes (~19 MB worst case)
    private var continuation: AsyncStream<AnalyzerInput>.Continuation?
    private var converter: AVAudioConverter?
    private var inputFormat: AVAudioFormat?
    private var targetFormat: AVAudioFormat?
    private var finishedInput = false
    private var cancelled = false
    private var settled = false
    private var workerTask: Task<Void, Never>?

    public init(sampleRate: Double, locale: Locale? = nil, onEvent: @escaping VoiceEvent.Handler) {
        self.inputSampleRate = sampleRate
        self.locale = locale ?? AppleOnDeviceSpeech.preferredLocale()
        self.onEvent = onEvent
        self.bufferResampler = VoiceResampler(inputSampleRate: sampleRate, targetSampleRate: 16_000)
        // Strongly capture self until run() completes so releasing the session right after finish()
        // never drops final words; defer clears workerTask to release the cycle.
        self.workerTask = Task<Void, Never>.detached(priority: .userInitiated) {
            defer { self.lock.withLock { self.workerTask = nil } }
            await self.run()
        }
    }

    public func push(_ samples: UnsafePointer<Float>, count: Int) {
        guard count > 0 else { return }
        let ready: (AsyncStream<AnalyzerInput>.Continuation, AVAudioConverter, AVAudioFormat, AVAudioFormat)? = lock.withLock {
            guard !finishedInput, !cancelled else { return nil }
            if let continuation, let converter, let inputFormat, let targetFormat {
                return (continuation, converter, inputFormat, targetFormat)
            }
            if let bufferResampler, bufferedPCM16.count < Self.maxBufferedPCM16Samples {
                let pcm16 = bufferResampler.convert(samples, count: count)
                let room = Self.maxBufferedPCM16Samples - bufferedPCM16.count
                if pcm16.count <= room {
                    bufferedPCM16.append(contentsOf: pcm16)
                } else if room > 0 {
                    bufferedPCM16.append(contentsOf: pcm16.prefix(room))
                }
            }
            return nil
        }
        if let (continuation, converter, inputFormat, targetFormat) = ready {
            let copy = Array(UnsafeBufferPointer(start: samples, count: count))
            if let buffer = Self.convert(copy, from: inputFormat, to: targetFormat, using: converter) {
                continuation.yield(AnalyzerInput(buffer: buffer))
            }
        }
    }

    public func finish() {
        let cont: AsyncStream<AnalyzerInput>.Continuation? = lock.withLock {
            guard !finishedInput, !cancelled else { return nil }
            finishedInput = true
            return continuation
        }
        cont?.finish()
    }

    public func cancel() {
        let (cont, task): (AsyncStream<AnalyzerInput>.Continuation?, Task<Void, Never>?) = lock.withLock {
            cancelled = true
            finishedInput = true
            settled = true
            bufferedPCM16.removeAll(keepingCapacity: false)
            let c = continuation
            continuation = nil
            return (c, workerTask)
        }
        cont?.finish()
        task?.cancel()
    }

    private func run() async {
        do {
            let setup = try await prepareModule()
            guard !isCancelled else { return }

            guard let inFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inputSampleRate, channels: 1, interleaved: false) else {
                emit(.failure("无法初始化录音格式"))
                return
            }
            let outFmt = setup.audioFormat
            guard let conv = AVAudioConverter(from: inFmt, to: outFmt) else {
                emit(.failure("无法转换语音格式"))
                return
            }

            let (stream, cont) = AsyncStream.makeStream(of: AnalyzerInput.self)
            let pending: ([Int16], Bool, Bool) = lock.withLock {
                if cancelled { return ([], true, true) }
                self.continuation = cont
                self.converter = conv
                self.inputFormat = inFmt
                self.targetFormat = outFmt
                let items = self.bufferedPCM16
                self.bufferedPCM16.removeAll(keepingCapacity: false)
                return (items, self.finishedInput, false)
            }
            if pending.2 {
                cont.finish()
                return
            }

            if !pending.0.isEmpty,
               let pcm16Fmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true),
               let bufferedConv = AVAudioConverter(from: pcm16Fmt, to: outFmt) {
                let chunkSize = 16_000 // 1 second per chunk
                var offset = 0
                while offset < pending.0.count {
                    let end = min(offset + chunkSize, pending.0.count)
                    if let buffer = Self.convertPCM16(pending.0[offset..<end], from: pcm16Fmt, to: outFmt, using: bufferedConv) {
                        cont.yield(AnalyzerInput(buffer: buffer))
                    }
                    offset = end
                }
            }
            if pending.1 {
                cont.finish()
            }

            let analyzer = SpeechAnalyzer(modules: [setup.module])
            try await analyzer.prepareToAnalyze(in: outFmt)

            let resultsTask = Task<String, Error> {
                try await setup.collect { [weak self] text in
                    self?.emit(.partial(text))
                }
            }

            try await analyzer.start(inputSequence: stream)
            try await analyzer.finalizeAndFinishThroughEndOfInput()

            let finalText = try await resultsTask.value
            if !isCancelled {
                emit(.final(finalText.trimmingCharacters(in: .whitespacesAndNewlines)))
            }
        } catch is CancellationError {
            // Cancelled by user.
        } catch {
            if !isCancelled {
                let message = (error as? VoiceServiceError)?.message ?? error.localizedDescription
                emit(.failure(message))
            }
        }
    }

    private struct PreparedModule {
        let module: any SpeechModule
        let audioFormat: AVAudioFormat
        let collect: (@Sendable (String) -> Void) async throws -> String
    }

    private func prepareModule() async throws -> PreparedModule {
        if let dictationLocale = await resolveDictationLocale() {
            let transcriber = DictationTranscriber(locale: dictationLocale, preset: .progressiveShortDictation)
            try await ensureAssetInstalled(for: [transcriber])
            let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
                ?? AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
            return PreparedModule(module: transcriber, audioFormat: format) { emitPartial in
                var finalized = ""
                var latest = ""
                for try await result in transcriber.results {
                    let piece = String(result.text.characters)
                    if result.isFinal {
                        finalized += piece
                        latest = finalized
                    } else {
                        latest = finalized + piece
                    }
                    if !latest.isEmpty { emitPartial(latest) }
                }
                return finalized.isEmpty ? latest : finalized
            }
        }

        if SpeechTranscriber.isAvailable, let transcribeLocale = await resolveTranscriberLocale() {
            let transcriber = SpeechTranscriber(
                locale: transcribeLocale,
                transcriptionOptions: [],
                reportingOptions: [.volatileResults, .fastResults],
                attributeOptions: []
            )
            try await ensureAssetInstalled(for: [transcriber])
            let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber])
                ?? AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
            return PreparedModule(module: transcriber, audioFormat: format) { emitPartial in
                var finalized = ""
                var latest = ""
                for try await result in transcriber.results {
                    let piece = String(result.text.characters)
                    if result.isFinal {
                        finalized += piece
                        latest = finalized
                    } else {
                        latest = finalized + piece
                    }
                    if !latest.isEmpty { emitPartial(latest) }
                }
                return finalized.isEmpty ? latest : finalized
            }
        }

        throw VoiceServiceError("当前系统语言暂不支持端侧语音识别")
    }

    private func resolveDictationLocale() async -> Locale? {
        if let exact = await DictationTranscriber.supportedLocale(equivalentTo: locale) { return exact }
        for id in Locale.preferredLanguages {
            if let found = await DictationTranscriber.supportedLocale(equivalentTo: Locale(identifier: id)) {
                return found
            }
        }
        return await DictationTranscriber.installedLocales.first
    }

    private func resolveTranscriberLocale() async -> Locale? {
        if let exact = await SpeechTranscriber.supportedLocale(equivalentTo: locale) { return exact }
        for id in Locale.preferredLanguages {
            if let found = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: id)) {
                return found
            }
        }
        return await SpeechTranscriber.installedLocales.first
    }

    private func ensureAssetInstalled(for modules: [any SpeechModule]) async throws {
        let status = await AssetInventory.status(forModules: modules)
        switch status {
        case .installed:
            return
        case .supported, .downloading:
            emit(.status("正在下载系统语音模型…"))
            if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
                try await request.downloadAndInstall()
            }
        case .unsupported:
            throw VoiceServiceError("这台设备不支持系统端侧语音识别")
        @unknown default:
            return
        }
    }

    private var isCancelled: Bool { lock.withLock { cancelled } }

    private func emit(_ event: VoiceEvent) {
        let shouldSend: Bool = lock.withLock {
            guard !cancelled, !settled else { return false }
            switch event {
            case .partial, .status, .full: return true
            case .final, .failure:
                settled = true
                return true
            }
        }
        guard shouldSend else { return }
        let handler = onEvent
        DispatchQueue.main.async {
            MainActor.assumeIsolated { handler(event) }
        }
    }

    private static func convertPCM16(
        _ samples: ArraySlice<Int16>,
        from inputFormat: AVAudioFormat,
        to outputFormat: AVAudioFormat,
        using converter: AVAudioConverter
    ) -> AVAudioPCMBuffer? {
        guard !samples.isEmpty,
              let source = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(samples.count)) else {
            return nil
        }
        samples.withUnsafeBufferPointer { ptr in
            if let base = ptr.baseAddress {
                source.int16ChannelData![0].update(from: base, count: samples.count)
            }
        }
        source.frameLength = AVAudioFrameCount(samples.count)
        if outputFormat == inputFormat {
            return source
        }
        let ratio = outputFormat.sampleRate / inputFormat.sampleRate
        let capacity = max(1, AVAudioFrameCount(Double(samples.count) * ratio) + 64)
        guard let target = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return nil }
        var provided = false
        var error: NSError?
        converter.convert(to: target, error: &error) { _, status in
            if provided {
                status.pointee = .noDataNow
                return nil
            }
            provided = true
            status.pointee = .haveData
            return source
        }
        guard error == nil, target.frameLength > 0 else { return nil }
        return target
    }

    private static func convert(
        _ samples: [Float],
        from inputFormat: AVAudioFormat,
        to outputFormat: AVAudioFormat,
        using converter: AVAudioConverter
    ) -> AVAudioPCMBuffer? {
        guard !samples.isEmpty,
              let source = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(samples.count)) else {
            return nil
        }
        samples.withUnsafeBufferPointer { ptr in
            source.floatChannelData![0].update(from: ptr.baseAddress!, count: samples.count)
        }
        source.frameLength = AVAudioFrameCount(samples.count)

        let ratio = outputFormat.sampleRate / inputFormat.sampleRate
        let capacity = max(1, AVAudioFrameCount(Double(samples.count) * ratio) + 64)
        guard let target = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: capacity) else { return nil }

        var provided = false
        var error: NSError?
        converter.convert(to: target, error: &error) { _, status in
            if provided {
                status.pointee = .noDataNow
                return nil
            }
            provided = true
            status.pointee = .haveData
            return source
        }
        guard error == nil, target.frameLength > 0 else { return nil }
        return target
    }
}
