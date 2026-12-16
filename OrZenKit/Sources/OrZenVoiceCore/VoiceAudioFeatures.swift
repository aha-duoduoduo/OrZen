import Accelerate
import Foundation

/// Streaming HTK-style Mel filterbank extractor (e.g. 39 log-mel bins + log energy with
/// sliding cepstral mean subtraction), backed by Accelerate for fast on-device ASR.
public final class VoiceHTKFbank: @unchecked Sendable {
    public let sampleRate: Int
    public let winSamples: Int
    public let hopSamples: Int
    public let nFft: Int
    public let numMelBins: Int
    public let appendEnergy: Bool
    public let preemphasis: Double
    public let cmsWindow: Int
    public var featureDim: Int { numMelBins + (appendEnergy ? 1 : 0) }

    private let hamming: [Double]
    private let twRe: [Double]
    private let twIm: [Double]
    private let melLo: [Int]
    private let melHi: [Int]
    private let melWLo: [Double]
    private let melWHi: [Double]

    private var pcmBuffer: [Int16] = []
    private var pendingSkip = 0
    private var hist: [[Double]] = []
    private var histHead = 0
    private var histSum: [Double]

    public static let sampleRateRange = 8_000...192_000
    public static let winSamplesRange = 16...4_096
    public static let hopSamplesRange = 1...4_096
    public static let nFftRange = 16...4_096
    public static let numMelBinsRange = 1...512
    public static let cmsWindowRange = 0...10_000

    public static func validate(
        sampleRate: Int,
        winSamples: Int,
        hopSamples: Int,
        nFft: Int,
        numMelBins: Int,
        preemphasis: Double,
        cmsWindow: Int
    ) throws {
        guard sampleRateRange.contains(sampleRate),
              winSamplesRange.contains(winSamples),
              hopSamplesRange.contains(hopSamples),
              nFftRange.contains(nFft),
              numMelBinsRange.contains(numMelBins),
              cmsWindowRange.contains(cmsWindow),
              preemphasis.isFinite, preemphasis >= 0, preemphasis <= 1 else {
            throw VoiceServiceError("声学特征参数超出有效范围")
        }
    }

    public init(
        sampleRate: Int = 16_000,
        winSamples: Int = 400,
        hopSamples: Int = 160,
        nFft: Int = 512,
        numMelBins: Int = 39,
        appendEnergy: Bool = true,
        preemphasis: Double = 0.97,
        cmsWindow: Int = 50
    ) {
        self.sampleRate = min(Self.sampleRateRange.upperBound, max(Self.sampleRateRange.lowerBound, sampleRate))
        self.winSamples = min(Self.winSamplesRange.upperBound, max(Self.winSamplesRange.lowerBound, winSamples))
        self.hopSamples = min(Self.hopSamplesRange.upperBound, max(Self.hopSamplesRange.lowerBound, hopSamples))
        let clampedFft = min(Self.nFftRange.upperBound, max(self.winSamples, nFft))
        let fftSize = Self.nextPowerOfTwo(clampedFft)
        self.nFft = fftSize
        self.numMelBins = min(Self.numMelBinsRange.upperBound, max(Self.numMelBinsRange.lowerBound, numMelBins))
        self.appendEnergy = appendEnergy
        self.preemphasis = preemphasis.isFinite ? min(1.0, max(0.0, preemphasis)) : 0.97
        self.cmsWindow = min(Self.cmsWindowRange.upperBound, max(Self.cmsWindowRange.lowerBound, cmsWindow))

        let pi = Double.pi
        var ham = [Double](repeating: 0, count: self.winSamples)
        let denom = Double(max(1, self.winSamples - 1))
        for n in 0..<self.winSamples {
            ham[n] = 0.54 - 0.46 * cos(2.0 * pi * Double(n) / denom)
        }
        self.hamming = ham

        let half = fftSize / 2
        var tr = [Double](repeating: 0, count: half)
        var ti = [Double](repeating: 0, count: half)
        for i in 0..<half {
            let a = -2.0 * pi * Double(i) / Double(fftSize)
            tr[i] = cos(a)
            ti[i] = sin(a)
        }
        self.twRe = tr
        self.twIm = ti

        let melScale: (Double) -> Double = { f in 1127.0 * log(1.0 + f / 700.0) }
        let hiMel = melScale(Double(self.sampleRate) / 2.0)
        var centers = [Double](repeating: 0, count: self.numMelBins + 1)
        for i in 1...(self.numMelBins + 1) {
            centers[i - 1] = hiMel * Double(i) / Double(self.numMelBins + 1)
        }

        var lo = [Int](repeating: 0, count: half)
        var hi = [Int](repeating: 0, count: half)
        var wl = [Double](repeating: 0, count: half)
        var wh = [Double](repeating: 0, count: half)
        for k in 1...half {
            let m = melScale(Double(k) * Double(self.sampleRate) / Double(fftSize))
            var c = 0
            while c < centers.count && centers[c] < m { c += 1 }
            let idx = k - 1
            if c == 0 {
                lo[idx] = 0; wl[idx] = m / max(1e-12, centers[0])
            } else if c < self.numMelBins {
                let w = (centers[c] - m) / max(1e-12, centers[c] - centers[c - 1])
                lo[idx] = c - 1; wl[idx] = w
                hi[idx] = c; wh[idx] = 1.0 - w
            } else if c == self.numMelBins {
                lo[idx] = self.numMelBins - 1
                wl[idx] = (centers[self.numMelBins] - m) / max(1e-12, centers[self.numMelBins] - centers[self.numMelBins - 1])
            }
        }
        self.melLo = lo
        self.melHi = hi
        self.melWLo = wl
        self.melWHi = wh
        self.histSum = [Double](repeating: 0, count: self.numMelBins + (appendEnergy ? 1 : 0))
    }

    public func reset() {
        pcmBuffer.removeAll(keepingCapacity: true)
        pendingSkip = 0
        hist.removeAll(keepingCapacity: true)
        histHead = 0
        for i in 0..<histSum.count { histSum[i] = 0 }
    }

    /// Pushes little-endian signed 16-bit PCM bytes and returns newly produced Float32 frames `[numFrames, featureDim]`.
    public func push(pcmBytes: Data) -> (frames: [Float], numFrames: Int) {
        let count = pcmBytes.count / 2
        if count > 0 {
            let skip = min(pendingSkip, count)
            pendingSkip -= skip
            let take = count - skip
            if take > 0 {
                pcmBytes.withUnsafeBytes { raw in
                    let ptr = raw.bindMemory(to: Int16.self)
                    pcmBuffer.reserveCapacity(pcmBuffer.count + take)
                    for i in skip..<count {
                        pcmBuffer.append(Int16(littleEndian: ptr[i]))
                    }
                }
            }
        }
        let dim = featureDim
        var out: [Float] = []
        var produced = 0
        var pos = 0
        while pos + winSamples <= pcmBuffer.count {
            let rawFrame = computeFrame(start: pos)
            if cmsWindow > 0 {
                if hist.count - histHead == cmsWindow {
                    let old = hist[histHead]
                    histHead += 1
                    for i in 0..<dim { histSum[i] -= old[i] }
                    if histHead > cmsWindow * 2 {
                        hist.removeFirst(histHead)
                        histHead = 0
                    }
                }
                hist.append(rawFrame)
                for i in 0..<dim { histSum[i] += rawFrame[i] }
                let inv = 1.0 / Double(max(1, hist.count - histHead))
                for i in 0..<dim {
                    out.append(Float(rawFrame[i] - histSum[i] * inv))
                }
            } else {
                for i in 0..<dim { out.append(Float(rawFrame[i])) }
            }
            produced += 1
            pos += hopSamples
        }
        if pos > 0 {
            if pos <= pcmBuffer.count {
                pcmBuffer.removeFirst(pos)
            } else {
                pendingSkip += pos - pcmBuffer.count
                pcmBuffer.removeAll(keepingCapacity: true)
            }
        }
        return (out, produced)
    }

    /// Digital silence frame normalized against the current sliding mean (used for chunk tail padding).
    public func silenceFrame() -> [Float] {
        let dim = featureDim
        var raw = [Double](repeating: 0, count: dim)
        if appendEnergy {
            raw[numMelBins] = log(1e-10)
        }
        if cmsWindow > 0 {
            let activeCount = hist.count - histHead
            let inv = 1.0 / Double(max(1, activeCount))
            return (0..<dim).map { Float(raw[$0] - histSum[$0] * inv) }
        }
        return raw.map(Float.init)
    }

    private func computeFrame(start: Int) -> [Double] {
        var re = [Double](repeating: 0, count: nFft)
        var im = [Double](repeating: 0, count: nFft)
        var energy = 0.0
        for n in 0..<winSamples {
            let v = Double(pcmBuffer[start + n])
            energy += v * v
            let pe = n == 0 ? v * (1.0 - preemphasis) : (v - preemphasis * Double(pcmBuffer[start + n - 1]))
            re[n] = pe * hamming[n]
        }
        fftInPlace(re: &re, im: &im)
        var out = [Double](repeating: 0, count: featureDim)
        let half = nFft / 2
        for k in 0..<half {
            let r = re[k + 1]
            let j = im[k + 1]
            let power = r * r + j * j
            out[melLo[k]] += power * melWLo[k]
            out[melHi[k]] += power * melWHi[k]
        }
        for i in 0..<numMelBins {
            out[i] = log(max(1.0, out[i]))
        }
        if appendEnergy {
            out[numMelBins] = log(max(1e-10, energy))
        }
        return out
    }

    private func fftInPlace(re: inout [Double], im: inout [Double]) {
        let n = nFft
        var j = 0
        for i in 1..<n {
            var bit = n >> 1
            while (j & bit) != 0 {
                j ^= bit
                bit >>= 1
            }
            j |= bit
            if i < j {
                re.swapAt(i, j)
                im.swapAt(i, j)
            }
        }
        var len = 2
        while len <= n {
            let step = n / len
            let half = len / 2
            var s = 0
            while s < n {
                for k in 0..<half {
                    let wr = twRe[k * step]
                    let wi = twIm[k * step]
                    let a = s + k
                    let b = a + half
                    let tr = re[b] * wr - im[b] * wi
                    let ti = re[b] * wi + im[b] * wr
                    re[b] = re[a] - tr
                    im[b] = im[a] - ti
                    re[a] += tr
                    im[a] += ti
                }
                s += len
            }
            len <<= 1
        }
    }

    private static func nextPowerOfTwo(_ v: Int) -> Int {
        var p = 1
        while p < v { p <<= 1 }
        return p
    }
}

/// Centered STFT + Slaney Mel filterbank extractor matching Whisper / Qwen3-ASR preprocessing,
/// accelerated via `vDSP_mmul` (tens of milliseconds faster than scalar DFT on mobile CPUs).
public enum VoiceWhisperMel {
    private struct CacheKey: Hashable {
        let sampleRate: Int
        let nFft: Int
        let numMelBins: Int
    }

    private final class Tables: @unchecked Sendable {
        let nFft: Int
        let nBins: Int
        let numMelBins: Int
        let hann: [Float]
        /// `[nFft, nBins]` real/imag DFT projection matrices for `vDSP_mmul`.
        let cosMatrix: [Float]
        let sinMatrix: [Float]
        /// `[nBins, numMelBins]` Slaney mel filterbank matrix.
        let melMatrix: [Float]

        init(sampleRate: Int, nFft: Int, numMelBins: Int) {
            self.nFft = nFft
            self.nBins = nFft / 2 + 1
            self.numMelBins = numMelBins

            let pi = Double.pi
            var h = [Float](repeating: 0, count: nFft)
            for i in 0..<nFft {
                h[i] = Float(0.5 * (1.0 - cos(2.0 * pi * Double(i) / Double(nFft))))
            }
            self.hann = h

            var cm = [Float](repeating: 0, count: nFft * nBins)
            var sm = [Float](repeating: 0, count: nFft * nBins)
            for i in 0..<nFft {
                for k in 0..<nBins {
                    let a = -2.0 * pi * Double(k) * Double(i) / Double(nFft)
                    cm[i * nBins + k] = Float(cos(a))
                    sm[i * nBins + k] = Float(sin(a))
                }
            }
            self.cosMatrix = cm
            self.sinMatrix = sm

            let hzToMel: (Double) -> Double = { hz in
                let fSp = 200.0 / 3.0
                let minLogHz = 1000.0
                let minLogMel = minLogHz / fSp
                let logStep = log(6.4) / 27.0
                return hz >= minLogHz ? (minLogMel + log(hz / minLogHz) / logStep) : (hz / fSp)
            }
            let melToHz: (Double) -> Double = { mel in
                let fSp = 200.0 / 3.0
                let minLogHz = 1000.0
                let minLogMel = minLogHz / fSp
                let logStep = log(6.4) / 27.0
                return mel >= minLogMel ? (minLogHz * exp(logStep * (mel - minLogMel))) : (fSp * mel)
            }

            let minMel = hzToMel(0.0)
            let maxMel = hzToMel(Double(sampleRate) / 2.0)
            var fPts = [Double](repeating: 0, count: numMelBins + 2)
            for i in 0..<(numMelBins + 2) {
                fPts[i] = melToHz(minMel + (maxMel - minMel) * Double(i) / Double(numMelBins + 1))
            }
            var fftFreqs = [Double](repeating: 0, count: nBins)
            for k in 0..<nBins {
                fftFreqs[k] = Double(sampleRate) * Double(k) / Double(nFft)
            }
            var mm = [Float](repeating: 0, count: nBins * numMelBins)
            for m in 0..<numMelBins {
                let f0 = fPts[m]
                let f1 = fPts[m + 1]
                let f2 = fPts[m + 2]
                let enorm = 2.0 / max(1e-12, f2 - f0)
                for k in 0..<nBins {
                    let fk = fftFreqs[k]
                    let lower = (fk - f0) / max(1e-12, f1 - f0)
                    let upper = (f2 - fk) / max(1e-12, f2 - f1)
                    let w = max(0.0, min(lower, upper)) * enorm
                    mm[k * numMelBins + m] = Float(w)
                }
            }
            self.melMatrix = mm
        }
    }

    private static let cacheLock = NSLock()
    private nonisolated(unsafe) static var tableCache: [CacheKey: Tables] = [:]

    private static func tables(sampleRate: Int, nFft: Int, numMelBins: Int) -> Tables {
        let key = CacheKey(sampleRate: sampleRate, nFft: nFft, numMelBins: numMelBins)
        return cacheLock.withLock {
            if let existing = tableCache[key] { return existing }
            let created = Tables(sampleRate: sampleRate, nFft: nFft, numMelBins: numMelBins)
            tableCache[key] = created
            return created
        }
    }

    /// Extracts `[numFrames, numMelBins]` Whisper-normalized Float32 log-mel features from
    /// little-endian Int16 PCM bytes.
    public static func extract(
        pcmBytes: Data,
        sampleRate: Int = 16_000,
        nFft: Int = 400,
        hopSamples: Int = 160,
        numMelBins: Int = 128,
        normalize: Bool = true
    ) -> (features: [Float], numFrames: Int) {
        let sampleCount = pcmBytes.count / 2
        guard sampleCount >= 2 else { return ([], 0) }
        var audio = [Float](repeating: 0, count: sampleCount)
        pcmBytes.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: Int16.self)
            let scale: Float = 1.0 / 32768.0
            for i in 0..<sampleCount {
                audio[i] = Float(Int16(littleEndian: ptr[i])) * scale
            }
        }
        return extract(
            samples: audio,
            sampleRate: sampleRate,
            nFft: nFft,
            hopSamples: hopSamples,
            numMelBins: numMelBins,
            normalize: normalize
        )
    }

    public static func validate(
        sampleRate: Int,
        nFft: Int,
        hopSamples: Int,
        numMelBins: Int
    ) throws {
        guard VoiceHTKFbank.sampleRateRange.contains(sampleRate),
              VoiceHTKFbank.nFftRange.contains(nFft),
              VoiceHTKFbank.hopSamplesRange.contains(hopSamples),
              VoiceHTKFbank.numMelBinsRange.contains(numMelBins) else {
            throw VoiceServiceError("梅尔频谱参数超出有效范围")
        }
    }

    public static func extract(
        samples: [Float],
        sampleRate: Int = 16_000,
        nFft: Int = 400,
        hopSamples: Int = 160,
        numMelBins: Int = 128,
        normalize: Bool = true
    ) -> (features: [Float], numFrames: Int) {
        let n = samples.count
        guard n >= 2,
              VoiceHTKFbank.sampleRateRange.contains(sampleRate),
              VoiceHTKFbank.nFftRange.contains(nFft),
              VoiceHTKFbank.hopSamplesRange.contains(hopSamples),
              VoiceHTKFbank.numMelBinsRange.contains(numMelBins) else {
            return ([], 0)
        }
        let tbl = tables(sampleRate: sampleRate, nFft: nFft, numMelBins: numMelBins)
        let pad = nFft / 2
        var padded = [Float](repeating: 0, count: n + 2 * pad)
        for i in 0..<pad {
            padded[i] = samples[min(n - 1, pad - i)]
        }
        for i in 0..<n { padded[pad + i] = samples[i] }
        for i in 0..<pad {
            padded[pad + n + i] = samples[max(0, n - 2 - i)]
        }

        let numFrames = (padded.count - nFft) / max(1, hopSamples)
        guard numFrames >= 2 else { return ([], 0) }

        // Assemble windowed frames `[numFrames, nFft]`.
        var frames = [Float](repeating: 0, count: numFrames * nFft)
        padded.withUnsafeBufferPointer { padBuf in
            tbl.hann.withUnsafeBufferPointer { winBuf in
                frames.withUnsafeMutableBufferPointer { dstBuf in
                    for t in 0..<numFrames {
                        let src = padBuf.baseAddress!.advanced(by: t * hopSamples)
                        let dst = dstBuf.baseAddress!.advanced(by: t * nFft)
                        vDSP_vmul(src, 1, winBuf.baseAddress!, 1, dst, 1, vDSP_Length(nFft))
                    }
                }
            }
        }

        // Batched DFT via BLAS-backed vDSP_mmul: `[numFrames, nFft] * [nFft, nBins] -> [numFrames, nBins]`.
        let nBins = tbl.nBins
        var re = [Float](repeating: 0, count: numFrames * nBins)
        var im = [Float](repeating: 0, count: numFrames * nBins)
        vDSP_mmul(frames, 1, tbl.cosMatrix, 1, &re, 1, vDSP_Length(numFrames), vDSP_Length(nBins), vDSP_Length(nFft))
        vDSP_mmul(frames, 1, tbl.sinMatrix, 1, &im, 1, vDSP_Length(numFrames), vDSP_Length(nBins), vDSP_Length(nFft))

        // Power spectrum: `re^2 + im^2`.
        var power = [Float](repeating: 0, count: numFrames * nBins)
        var imSq = [Float](repeating: 0, count: numFrames * nBins)
        vDSP_vsq(re, 1, &power, 1, vDSP_Length(power.count))
        vDSP_vsq(im, 1, &imSq, 1, vDSP_Length(imSq.count))
        vDSP_vadd(power, 1, imSq, 1, &power, 1, vDSP_Length(power.count))

        // Mel projection: `[numFrames, nBins] * [nBins, numMelBins] -> [numFrames, numMelBins]`.
        var mel = [Float](repeating: 0, count: numFrames * numMelBins)
        vDSP_mmul(power, 1, tbl.melMatrix, 1, &mel, 1, vDSP_Length(numFrames), vDSP_Length(numMelBins), vDSP_Length(nBins))

        if normalize {
            var maxLog: Float = -.greatestFiniteMagnitude
            for i in 0..<mel.count {
                let lv = log10(max(1e-10, mel[i]))
                mel[i] = lv
                if lv > maxLog { maxLog = lv }
            }
            let floorVal = maxLog - 8.0
            for i in 0..<mel.count {
                mel[i] = (max(mel[i], floorVal) + 4.0) / 4.0
            }
        }
        return (mel, numFrames)
    }
}
