import AudioToolbox
import AVFoundation
import Foundation

/// Converts mono Float32 microphone samples into Int16 mono PCM at the requested sample rate.
public final class VoiceResampler: @unchecked Sendable {
    private let inputFormat: AVAudioFormat
    private let outputFormat: AVAudioFormat
    private let converter: AVAudioConverter
    private let ratio: Double

    public let targetSampleRate: Double

    public init?(inputSampleRate: Double, targetSampleRate: Double = 16_000) {
        guard inputSampleRate > 0, targetSampleRate > 0,
              let inputFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: inputSampleRate, channels: 1, interleaved: false),
              let outputFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: targetSampleRate, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: inputFormat, to: outputFormat) else { return nil }
        self.inputFormat = inputFormat
        self.outputFormat = outputFormat
        self.converter = converter
        self.targetSampleRate = targetSampleRate
        self.ratio = targetSampleRate / inputSampleRate
    }

    /// Converts a slice of Float32 mono samples into Int16 samples.
    public func convert(_ samples: UnsafePointer<Float>, count: Int) -> [Int16] {
        guard count > 0 else { return [] }
        if abs(inputFormat.sampleRate - outputFormat.sampleRate) < 0.5 {
            var out = [Int16](repeating: 0, count: count)
            for i in 0..<count {
                let clamped = max(-1.0, min(1.0, samples[i]))
                out[i] = Int16(clamping: Int((clamped * 32767.0).rounded()))
            }
            return out
        }
        var out: [Int16] = []
        out.reserveCapacity(Int(Double(count) * ratio) + 64)
        var offset = 0
        let maxChunk = 4096
        while offset < count {
            let chunkCount = min(maxChunk, count - offset)
            guard let source = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(chunkCount)),
                  let target = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: AVAudioFrameCount(Double(chunkCount) * ratio) + 64) else {
                break
            }
            source.floatChannelData![0].update(from: samples.advanced(by: offset), count: chunkCount)
            source.frameLength = AVAudioFrameCount(chunkCount)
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
            if error == nil, let channel = target.int16ChannelData {
                let n = Int(target.frameLength)
                if n > 0 {
                    out.append(contentsOf: UnsafeBufferPointer(start: channel[0], count: n))
                }
            }
            offset += chunkCount
        }
        return out
    }
}

/// Encodes fixed-duration 16 kHz mono Int16 PCM frames into raw Opus packets using Apple's built-in
/// AudioToolbox Opus encoder (`kAudioFormatOpus`), with zero external codec libraries.
public final class VoiceOpusEncoder: @unchecked Sendable {
    private var converter: AudioConverterRef?
    private let samplesPerFrame: Int
    private var outputBuffer: [UInt8]

    public init(sampleRate: Int = 16_000, frameMs: Int = 20, bitrate: Int = 32_000) throws {
        let supportedRates: Set<Int> = [8_000, 12_000, 16_000, 24_000, 48_000]
        let rate = supportedRates.contains(sampleRate) ? sampleRate : 16_000
        let frameSamples = max(1, rate * frameMs / 1_000)
        self.samplesPerFrame = frameSamples
        self.outputBuffer = [UInt8](repeating: 0, count: 4_000)

        var inDesc = AudioStreamBasicDescription(
            mSampleRate: Float64(rate),
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 2,
            mFramesPerPacket: 1,
            mBytesPerFrame: 2,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 16,
            mReserved: 0
        )
        var outDesc = AudioStreamBasicDescription(
            mSampleRate: Float64(rate),
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: UInt32(frameSamples),
            mBytesPerFrame: 0,
            mChannelsPerFrame: 1,
            mBitsPerChannel: 0,
            mReserved: 0
        )
        var conv: AudioConverterRef?
        let status = AudioConverterNew(&inDesc, &outDesc, &conv)
        guard status == noErr, let conv else {
            throw VoiceServiceError("系统音频压缩编码器不可用（\(status)）")
        }
        var targetBitrate = UInt32(max(6_000, min(128_000, bitrate)))
        _ = AudioConverterSetProperty(
            conv,
            kAudioConverterEncodeBitRate,
            UInt32(MemoryLayout<UInt32>.size),
            &targetBitrate
        )
        self.converter = conv
    }

    deinit {
        if let converter {
            AudioConverterDispose(converter)
        }
    }

    /// Encodes one Int16 frame (`samplesPerFrame` samples) into a single raw Opus packet.
    public func encode(frame: [Int16]) throws -> Data {
        guard let converter else { throw VoiceServiceError("音频编码器已关闭") }
        let input: [Int16]
        if frame.count == samplesPerFrame {
            input = frame
        } else {
            var padded = frame
            if padded.count < samplesPerFrame {
                padded.append(contentsOf: repeatElement(0, count: samplesPerFrame - padded.count))
            } else {
                padded = Array(padded.prefix(samplesPerFrame))
            }
            input = padded
        }

        var packetCount: UInt32 = 1
        var packetDesc = AudioStreamPacketDescription()

        let status: OSStatus = input.withUnsafeBytes { rawIn in
            outputBuffer.withUnsafeMutableBytes { rawOut in
                var outList = AudioBufferList(
                    mNumberBuffers: 1,
                    mBuffers: AudioBuffer(
                        mNumberChannels: 1,
                        mDataByteSize: UInt32(rawOut.count),
                        mData: rawOut.baseAddress
                    )
                )
                struct InputContext {
                    var bytes: UnsafeRawPointer
                    var byteSize: UInt32
                    var frames: UInt32
                    var consumed: Bool
                }
                var ctx = InputContext(
                    bytes: rawIn.baseAddress!,
                    byteSize: UInt32(rawIn.count),
                    frames: UInt32(samplesPerFrame),
                    consumed: false
                )
                return withUnsafeMutablePointer(to: &ctx) { ctxPtr in
                    AudioConverterFillComplexBuffer(
                        converter,
                        { _, ioNumberDataPackets, ioData, _, inUserData in
                            guard let inUserData else {
                                ioNumberDataPackets.pointee = 0
                                return noErr
                            }
                            let ptr = inUserData.assumingMemoryBound(to: InputContext.self)
                            if ptr.pointee.consumed {
                                ioNumberDataPackets.pointee = 0
                                return noErr
                            }
                            ptr.pointee.consumed = true
                            ioData.pointee.mNumberBuffers = 1
                            ioData.pointee.mBuffers.mNumberChannels = 1
                            ioData.pointee.mBuffers.mData = UnsafeMutableRawPointer(mutating: ptr.pointee.bytes)
                            ioData.pointee.mBuffers.mDataByteSize = ptr.pointee.byteSize
                            ioNumberDataPackets.pointee = ptr.pointee.frames
                            return noErr
                        },
                        ctxPtr,
                        &packetCount,
                        &outList,
                        &packetDesc
                    )
                }
            }
        }
        guard status == noErr, packetCount > 0, packetDesc.mDataByteSize > 0 else {
            throw VoiceServiceError("音频压缩编码失败（\(status)）")
        }
        let start = Int(packetDesc.mStartOffset)
        let length = Int(packetDesc.mDataByteSize)
        return Data(outputBuffer[start..<(start + length)])
    }
}

/// Wraps raw mono 16-bit little-endian PCM bytes in a standard RIFF/WAVE container.
public enum VoiceWAVWriter {
    public static func encode(pcmData: Data, sampleRate: Int = 16_000, channels: UInt16 = 1, bitsPerSample: UInt16 = 16) -> Data {
        let byteRate = UInt32(sampleRate) * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)
        let dataSize = UInt32(pcmData.count)
        let chunkSize = 36 + dataSize

        var out = Data(capacity: 44 + pcmData.count)
        out.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
        out.appendLittleEndian(chunkSize)
        out.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"
        out.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
        out.appendLittleEndian(UInt32(16))               // PCM subchunk size
        out.appendLittleEndian(UInt16(1))                // AudioFormat = PCM
        out.appendLittleEndian(channels)
        out.appendLittleEndian(UInt32(sampleRate))
        out.appendLittleEndian(byteRate)
        out.appendLittleEndian(blockAlign)
        out.appendLittleEndian(bitsPerSample)
        out.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
        out.appendLittleEndian(dataSize)
        out.append(pcmData)
        return out
    }

    public static func encode(samples: [Int16], sampleRate: Int = 16_000) -> Data {
        let pcm = samples.withUnsafeBytes { Data($0) }
        return encode(pcmData: pcm, sampleRate: sampleRate)
    }
}

/// Output chunk produced by `VoiceAudioFramer`.
public enum VoiceEncodedChunk: Sendable, Equatable {
    case pcm(Data)
    case opus([Data])
}

/// Turns arbitrary-rate Float32 microphone samples into framed, optionally compressed audio chunks
/// (or a whole WAV recording on flush), with optional leading silence frames for server VAD.
public final class VoiceAudioFramer: @unchecked Sendable {
    private let spec: VoiceAudioSpec
    private let resampler: VoiceResampler
    private let opusEncoder: VoiceOpusEncoder?
    private let frameSamples: Int
    private var pendingSamples: [Int16] = []
    private var pendingPCM = Data()
    private var pendingOpus: [Data] = []
    private var wavPCM = Data()
    private var queuedFramesInBatch = 0
    private var leadPrepended = false
    /// Cap whole-utterance WAV accumulation at 5 minutes to protect RAM.
    private let maxWAVBytes: Int

    /// The whole recording reached its limit; more samples are not kept.
    public var isFull: Bool { spec.format == .wav && wavPCM.count >= maxWAVBytes }

    public init(inputSampleRate: Double, spec: VoiceAudioSpec) throws {
        guard let resampler = VoiceResampler(inputSampleRate: inputSampleRate, targetSampleRate: Double(spec.sampleRate)) else {
            throw VoiceServiceError("不支持当前的麦克风采样率")
        }
        self.spec = spec
        self.resampler = resampler
        self.frameSamples = spec.samplesPerFrame
        self.maxWAVBytes = spec.sampleRate * 2 * 300
        if spec.format == .opus {
            self.opusEncoder = try VoiceOpusEncoder(sampleRate: spec.sampleRate, frameMs: spec.frameMs, bitrate: spec.bitrate)
        } else {
            self.opusEncoder = nil
        }
    }

    /// Feeds microphone samples and returns any complete batched chunks ready to send.
    public func push(_ samples: UnsafePointer<Float>, count: Int) throws -> [VoiceEncodedChunk] {
        var chunks: [VoiceEncodedChunk] = []
        if !leadPrepended {
            leadPrepended = true
            let leadFrames = spec.leadSilenceMs > 0 ? max(0, spec.leadSilenceMs / max(1, spec.frameMs)) : 0
            if leadFrames > 0 {
                let zeroFrame = [Int16](repeating: 0, count: frameSamples)
                for _ in 0..<leadFrames {
                    if let chunk = try consume(frame: zeroFrame) { chunks.append(chunk) }
                }
            }
        }
        let converted = resampler.convert(samples, count: count)
        if !converted.isEmpty {
            pendingSamples.append(contentsOf: converted)
        }
        while pendingSamples.count >= frameSamples {
            let frame = Array(pendingSamples.prefix(frameSamples))
            pendingSamples.removeFirst(frameSamples)
            if let chunk = try consume(frame: frame) {
                chunks.append(chunk)
            }
        }
        return chunks
    }

    /// Flushes any trailing partial frame (zero-padded) and remaining batched packets, returning
    /// the tail chunk (for streaming) and/or full WAV bytes (for `.wav` format).
    public func flush() throws -> (tail: VoiceEncodedChunk?, wav: Data?) {
        var tail: VoiceEncodedChunk?
        if !pendingSamples.isEmpty {
            var last = pendingSamples
            pendingSamples.removeAll(keepingCapacity: false)
            if last.count < frameSamples {
                last.append(contentsOf: repeatElement(0, count: frameSamples - last.count))
            }
            tail = try consume(frame: last)
        }
        if tail == nil {
            switch spec.format {
            case .pcm:
                if !pendingPCM.isEmpty {
                    tail = .pcm(pendingPCM)
                    pendingPCM.removeAll(keepingCapacity: false)
                    queuedFramesInBatch = 0
                }
            case .opus:
                if !pendingOpus.isEmpty {
                    tail = .opus(pendingOpus)
                    pendingOpus.removeAll(keepingCapacity: false)
                    queuedFramesInBatch = 0
                }
            case .wav:
                break
            }
        }
        let wav: Data? = spec.format == .wav ? VoiceWAVWriter.encode(pcmData: wavPCM, sampleRate: spec.sampleRate) : nil
        wavPCM.removeAll(keepingCapacity: false)
        return (tail, wav)
    }

    private func consume(frame: [Int16]) throws -> VoiceEncodedChunk? {
        switch spec.format {
        case .wav:
            if wavPCM.count < maxWAVBytes {
                let remaining = maxWAVBytes - wavPCM.count
                frame.withUnsafeBytes { raw in
                    let take = min(raw.count, remaining)
                    if take > 0, let base = raw.baseAddress {
                        wavPCM.append(base.assumingMemoryBound(to: UInt8.self), count: take)
                    }
                }
            }
            return nil
        case .pcm:
            frame.withUnsafeBytes { pendingPCM.append(contentsOf: $0) }
            queuedFramesInBatch += 1
            if queuedFramesInBatch >= spec.chunkFrames {
                let out = pendingPCM
                pendingPCM.removeAll(keepingCapacity: true)
                queuedFramesInBatch = 0
                return .pcm(out)
            }
            return nil
        case .opus:
            guard let opusEncoder else { return nil }
            let packet = try opusEncoder.encode(frame: frame)
            pendingOpus.append(packet)
            queuedFramesInBatch += 1
            if queuedFramesInBatch >= spec.chunkFrames {
                let out = pendingOpus
                pendingOpus.removeAll(keepingCapacity: true)
                queuedFramesInBatch = 0
                return .opus(out)
            }
            return nil
        }
    }
}

private extension Data {
    mutating func appendLittleEndian<T: FixedWidthInteger>(_ value: T) {
        var le = value.littleEndian
        Swift.withUnsafeBytes(of: &le) { append(contentsOf: $0) }
    }
}
