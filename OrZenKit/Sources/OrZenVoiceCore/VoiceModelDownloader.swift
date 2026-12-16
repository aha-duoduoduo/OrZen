import CryptoKit
import Foundation

/// High-level readiness and download progress for a custom service's declared on-device models.
public enum VoiceModelState: Sendable, Equatable {
    case notNeeded
    case notDownloaded(totalBytes: Int64?, resumableBytes: Int64)
    case downloading(downloadedBytes: Int64, totalBytes: Int64?, assetName: String)
    case paused(downloadedBytes: Int64, totalBytes: Int64?)
    case verifying(assetName: String)
    case extracting(assetName: String)
    case preparing
    case ready(diskBytes: Int64)
    case failed(message: String, canResume: Bool)

    public var isReady: Bool {
        if case .ready = self { return true }
        if case .notNeeded = self { return true }
        return false
    }

    public var isActive: Bool {
        switch self {
        case .downloading, .verifying, .extracting, .preparing: return true
        default: return false
        }
    }
}

/// Resumable, integrity-verified on-device model downloader for custom recognition services.
/// Writes chunks directly to `<modelsDir>/.downloading/<id>.part` via HTTP `Range` requests,
/// verifies size/SHA-256/MD5 before atomic extraction, and never leaves corrupt assets in place.
public final class VoiceModelDownloader: NSObject, @unchecked Sendable {
    public typealias ProgressHandler = @Sendable (VoiceModelState) -> Void

    private struct ReadyMarker: Codable {
        var signature: String
        var completedAt: Date
    }

    private static let activeDirsLock = NSLock()
    private nonisolated(unsafe) static var activeDirs: Set<String> = []

    private static func dirKey(_ dir: URL) -> String {
        dir.resolvingSymlinksInPath().standardizedFileURL.path
    }

    /// Returns true while `downloadAndPrepare` is actively running for `modelsDir`.
    public static func isActive(modelsDir: URL) -> Bool {
        let key = dirKey(modelsDir)
        return activeDirsLock.withLock { activeDirs.contains(key) }
    }

    /// Marks `url` as excluded from iCloud / Time Machine backups (re-downloadable model weights).
    public static func excludeFromBackup(_ url: URL) {
        var target = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? target.setResourceValues(values)
    }

    // MARK: Inspection & Cleanup

    /// Computes a deterministic signature for a manifest's model declarations and prepare digest
    /// so changing model URLs, hashes, or prepare behavior automatically invalidates an older ready marker.
    public static func manifestSignature(for manifest: VoiceCustomManifest) -> String {
        struct Payload: Encodable {
            let models: [VoiceModelAssetSpec]
            let hasPrepare: Bool
            let prepareDigest: String?
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = (try? encoder.encode(Payload(
            models: manifest.models,
            hasPrepare: manifest.hasPrepare,
            prepareDigest: manifest.prepareDigest
        ))) ?? Data()
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// Whether a new version of a service needs its models downloaded and prepared again: the
    /// downloads changed, or `prepare` / `prepareVersion` did.
    public static func modelsNeedRefresh(from old: VoiceCustomManifest, to new: VoiceCustomManifest) -> Bool {
        manifestSignature(for: old) != manifestSignature(for: new)
    }

    /// Removes orphaned `.staging-*` directories left behind by interrupted extractions.
    /// Never touches a directory while `downloadAndPrepare` is actively running in it.
    public static func cleanOrphanedStaging(in modelsDir: URL) {
        guard !isActive(modelsDir: modelsDir) else { return }
        let fm = FileManager.default
        guard let items = try? fm.contentsOfDirectory(at: modelsDir, includingPropertiesForKeys: nil) else { return }
        for item in items where item.lastPathComponent.hasPrefix(".staging-") {
            try? fm.removeItem(at: item)
        }
    }

    /// Pure read-only inspection of the current on-disk state for a service's declared models.
    /// Never mutates or deletes any files so concurrent downloads/extractions remain untouched.
    public static func inspectState(manifest: VoiceCustomManifest, modelsDir: URL) -> VoiceModelState {
        guard !manifest.models.isEmpty else { return .notNeeded }
        let fm = FileManager.default
        let markerURL = modelsDir.appendingPathComponent(".ready.json")
        if let data = try? Data(contentsOf: markerURL),
           let marker = try? JSONDecoder().decode(ReadyMarker.self, from: data),
           marker.signature == manifestSignature(for: manifest),
           verifyReadyContents(manifest: manifest, modelsDir: modelsDir) {
            return .ready(diskBytes: directorySize(modelsDir))
        }
        let expectedTotal = sumExpectedBytes(manifest.models)
        let partial = partialDownloadedBytes(manifest: manifest, modelsDir: modelsDir)
        if partial > 0 && fm.fileExists(atPath: modelsDir.appendingPathComponent(".downloading").path) {
            return .notDownloaded(totalBytes: expectedTotal, resumableBytes: partial)
        }
        return .notDownloaded(totalBytes: expectedTotal, resumableBytes: 0)
    }

    /// Removes all downloaded models, partial files, and markers for one service.
    public static func clearModels(in modelsDir: URL) {
        try? FileManager.default.removeItem(at: modelsDir)
    }

    /// Downloads (or resumes), verifies, extracts, and prepares all declared model assets for one service.
    public static func downloadAndPrepare(
        manifest: VoiceCustomManifest,
        source: String,
        config: [String: String],
        storage: VoiceStateStore,
        modelsDir: URL,
        redownload: Bool = false,
        onProgress: @escaping ProgressHandler
    ) async throws {
        guard !manifest.models.isEmpty else {
            onProgress(.notNeeded)
            return
        }
        let fm = FileManager.default
        if redownload {
            clearModels(in: modelsDir)
        }
        try fm.createDirectory(at: modelsDir, withIntermediateDirectories: true)
        excludeFromBackup(modelsDir)

        let key = dirKey(modelsDir)
        cleanOrphanedStaging(in: modelsDir)
        activeDirsLock.withLock { _ = activeDirs.insert(key) }
        defer { activeDirsLock.withLock { _ = activeDirs.remove(key) } }

        let markerURL = modelsDir.appendingPathComponent(".ready.json")
        try? fm.removeItem(at: markerURL)

        let downloadingDir = modelsDir.appendingPathComponent(".downloading", isDirectory: true)
        try fm.createDirectory(at: downloadingDir, withIntermediateDirectories: true)
        let sandbox = try VoiceModelSandbox(rootURL: modelsDir)

        let totalExpected = sumExpectedBytes(manifest.models)
        var completedBytes: Int64 = 0

        for asset in manifest.models {
            try Task.checkCancellation()
            let destRel = asset.resolvedDestination
            let destURL = try sandbox.resolve(destRel)
            let assetDoneStamp = downloadingDir.appendingPathComponent("\(asset.id).done")

            // Skip already-verified assets when resuming a multi-asset service download.
            if fm.fileExists(atPath: assetDoneStamp.path), fm.fileExists(atPath: destURL.path) {
                completedBytes += asset.size ?? 0
                continue
            }

            let partURL = downloadingDir.appendingPathComponent("\(asset.id).part")
            let metaURL = downloadingDir.appendingPathComponent("\(asset.id).meta.json")
            guard let url = URL(string: asset.url) else {
                throw VoiceServiceError("模型“\(asset.name)”的下载地址无效")
            }

            // If existing .part is already larger than declared size, wipe it to avoid corrupt state.
            var resumeOffset = fileSize(partURL)
            if let expected = asset.size, resumeOffset > expected {
                try? fm.removeItem(at: partURL)
                try? fm.removeItem(at: metaURL)
                resumeOffset = 0
            }

            let baseCompleted = completedBytes
            let needsFetch = (asset.size == nil) || (resumeOffset < (asset.size ?? 0))
            let lowerDest = destRel.lowercased()
            let allowHTML = lowerDest.hasSuffix(".html") || lowerDest.hasSuffix(".htm")
            if needsFetch {
                var attempt = 0
                while attempt < 2 {
                    attempt += 1
                    try Task.checkCancellation()
                    let prevMeta: VoiceModelDownloadMeta? = resumeOffset > 0
                        ? (try? Data(contentsOf: metaURL)).flatMap { try? JSONDecoder().decode(VoiceModelDownloadMeta.self, from: $0) }
                        : nil
                    onProgress(.downloading(downloadedBytes: baseCompleted + resumeOffset, totalBytes: totalExpected, assetName: asset.name))
                    let active = VoiceModelTransfer(
                        partURL: partURL,
                        metaURL: metaURL,
                        previousMeta: prevMeta,
                        existingBytes: resumeOffset,
                        expectedSize: asset.size,
                        allowHTML: allowHTML
                    ) { cur, thisTotal in
                        let grandTotal: Int64? = totalExpected ?? thisTotal
                        onProgress(.downloading(downloadedBytes: baseCompleted + cur, totalBytes: grandTotal, assetName: asset.name))
                    }
                    do {
                        try await active.start(url: url, resumeOffset: resumeOffset)
                        break
                    } catch is VoiceModelResourceChangedError {
                        // Upstream file changed while resuming: wipe stale .part and restart cleanly from byte 0.
                        try? fm.removeItem(at: partURL)
                        try? fm.removeItem(at: metaURL)
                        resumeOffset = 0
                        if attempt >= 2 {
                            throw VoiceServiceError("模型文件在下载途中发生变化，请重试")
                        }
                    }
                }
            }

            try Task.checkCancellation()
            onProgress(.verifying(assetName: asset.name))
            do {
                try verifyDownloadedFile(partURL, asset: asset, allowHTML: allowHTML)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                // Corrupt download: remove the .part and validator immediately so the next retry starts clean.
                try? fm.removeItem(at: partURL)
                try? fm.removeItem(at: metaURL)
                throw error
            }

            try Task.checkCancellation()
            if asset.extract == .none {
                try fm.createDirectory(at: destURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                if fm.fileExists(atPath: destURL.path) { try fm.removeItem(at: destURL) }
                try fm.moveItem(at: partURL, to: destURL)
                try? fm.removeItem(at: metaURL)
            } else {
                onProgress(.extracting(assetName: asset.name))
                let staging = modelsDir.appendingPathComponent(".staging-\(asset.id)-\(UUID().uuidString)", isDirectory: true)
                try fm.createDirectory(at: staging, withIntermediateDirectories: true)
                do {
                    try await extractArchiveCancellable(archiveURL: partURL, format: asset.extract, to: staging)
                    try Task.checkCancellation()
                    if fm.fileExists(atPath: destURL.path) { try fm.removeItem(at: destURL) }
                    try fm.createDirectory(at: destURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try fm.moveItem(at: staging, to: destURL)
                    try? fm.removeItem(at: partURL)
                    try? fm.removeItem(at: metaURL)
                } catch is CancellationError {
                    // Interrupted extraction: clean staging, keep verified .part so resume won't re-download.
                    try? fm.removeItem(at: staging)
                    throw CancellationError()
                } catch {
                    try? fm.removeItem(at: staging)
                    try? fm.removeItem(at: partURL)
                    try? fm.removeItem(at: metaURL)
                    throw error
                }
            }
            try Data("ok".utf8).write(to: assetDoneStamp, options: .atomic)
            completedBytes += asset.size ?? fileSize(destURL)
        }

        try Task.checkCancellation()
        if manifest.hasPrepare {
            onProgress(.preparing)
            try await VoiceCustomRuntime.shared.runPrepare(
                source: source,
                config: config,
                storage: storage,
                modelsDir: modelsDir
            )
        }

        try Task.checkCancellation()
        try? fm.removeItem(at: downloadingDir)
        let marker = ReadyMarker(signature: manifestSignature(for: manifest), completedAt: Date())
        let markerData = try JSONEncoder().encode(marker)
        try markerData.write(to: markerURL, options: .atomic)
        excludeFromBackup(modelsDir)
        onProgress(.ready(diskBytes: directorySize(modelsDir)))
    }

    /// Runs archive extraction on a utility background queue while promptly honoring Swift task cancellation.
    private static func extractArchiveCancellable(
        archiveURL: URL,
        format: VoiceModelExtractFormat,
        to stagingDir: URL
    ) async throws {
        try Task.checkCancellation()
        final class CancelFlag: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            var isCancelled: Bool { lock.withLock { value } }
            func cancel() { lock.withLock { value = true } }
        }
        let flag = CancelFlag()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                DispatchQueue.global(qos: .userInitiated).async {
                    do {
                        try VoiceArchiveExtractor.extract(
                            archiveURL: archiveURL,
                            format: format,
                            to: stagingDir,
                            shouldCancel: { flag.isCancelled }
                        )
                        if flag.isCancelled {
                            cont.resume(throwing: CancellationError())
                        } else {
                            cont.resume()
                        }
                    } catch {
                        cont.resume(throwing: flag.isCancelled ? CancellationError() : error)
                    }
                }
            }
        } onCancel: {
            flag.cancel()
        }
    }

    // MARK: Integrity & Sizing Helpers

    private static func verifyDownloadedFile(_ fileURL: URL, asset: VoiceModelAssetSpec, allowHTML: Bool) throws {
        let actualSize = fileSize(fileURL)
        guard actualSize > 0 else {
            throw VoiceServiceError("模型“\(asset.name)”下载结果为空，已自动清理")
        }
        if let expectedSize = asset.size, actualSize != expectedSize {
            throw VoiceServiceError("模型“\(asset.name)”文件大小不符，已自动清理，请重试")
        }

        // Magic-byte check for archives & HTML/XML error-page sniff when no size/hash was declared.
        let headFH = try FileHandle(forReadingFrom: fileURL)
        let head = (try? headFH.read(upToCount: 512)) ?? Data()
        try? headFH.close()

        switch asset.extract {
        case .zip:
            guard head.count >= 4, head[0] == 0x50, head[1] == 0x4B else {
                throw VoiceServiceError("模型“\(asset.name)”不是有效的 ZIP 压缩包，已自动清理")
            }
        case .tarGz:
            guard head.count >= 2, head[0] == 0x1F, head[1] == 0x8B else {
                throw VoiceServiceError("模型“\(asset.name)”不是有效的 tar.gz 压缩包，已自动清理")
            }
        case .tarBz2:
            guard head.count >= 3, head[0] == 0x42, head[1] == 0x5A, head[2] == 0x68 else {
                throw VoiceServiceError("模型“\(asset.name)”不是有效的 tar.bz2 压缩包，已自动清理")
            }
        case .none:
            if !allowHTML && asset.size == nil && asset.sha256 == nil && asset.md5 == nil {
                let prefix = String(decoding: head, as: UTF8.self)
                    .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if prefix.hasPrefix("<!doctype html") || prefix.hasPrefix("<html") || prefix.hasPrefix("<?xml") {
                    throw VoiceServiceError("模型“\(asset.name)”下载内容像是错误页面而非模型文件，已自动清理")
                }
            }
        }

        if asset.sha256 != nil || asset.md5 != nil {
            let fh = try FileHandle(forReadingFrom: fileURL)
            defer { try? fh.close() }
            var sha = SHA256()
            var md5 = Insecure.MD5()
            while true {
                try Task.checkCancellation()
                guard let chunk = try fh.read(upToCount: 1024 * 1024), !chunk.isEmpty else { break }
                if asset.sha256 != nil { sha.update(data: chunk) }
                if asset.md5 != nil { md5.update(data: chunk) }
            }
            if let expectedSha = asset.sha256 {
                let actualSha = sha.finalize().map { String(format: "%02x", $0) }.joined()
                guard actualSha == expectedSha else {
                    throw VoiceServiceError("模型“\(asset.name)”SHA-256 校验失败，已自动清理")
                }
            }
            if let expectedMd5 = asset.md5 {
                let actualMd5 = md5.finalize().map { String(format: "%02x", $0) }.joined()
                guard actualMd5 == expectedMd5 else {
                    throw VoiceServiceError("模型“\(asset.name)”MD5 校验失败，已自动清理")
                }
            }
        }
    }

    private static func verifyReadyContents(manifest: VoiceCustomManifest, modelsDir: URL) -> Bool {
        let fm = FileManager.default
        if manifest.hasPrepare {
            // Scripts with prepare() may transform and delete raw downloaded archives; require at
            // least one real non-hidden file inside modelsDir.
            guard let items = try? fm.contentsOfDirectory(atPath: modelsDir.path) else { return false }
            return items.contains { !$0.hasPrefix(".") }
        }
        guard let sandbox = try? VoiceModelSandbox(rootURL: modelsDir) else { return false }
        for asset in manifest.models {
            guard let dest = try? sandbox.resolve(asset.resolvedDestination),
                  fm.fileExists(atPath: dest.path) else { return false }
        }
        return true
    }

    private static func sumExpectedBytes(_ models: [VoiceModelAssetSpec]) -> Int64? {
        var total: Int64 = 0
        for m in models {
            guard let sz = m.size, sz > 0 else { return nil }
            total += sz
        }
        return total > 0 ? total : nil
    }

    private static func partialDownloadedBytes(manifest: VoiceCustomManifest, modelsDir: URL) -> Int64 {
        let downloadingDir = modelsDir.appendingPathComponent(".downloading", isDirectory: true)
        var sum: Int64 = 0
        for asset in manifest.models {
            let doneStamp = downloadingDir.appendingPathComponent("\(asset.id).done")
            if FileManager.default.fileExists(atPath: doneStamp.path) {
                sum += asset.size ?? 0
            } else {
                sum += fileSize(downloadingDir.appendingPathComponent("\(asset.id).part"))
            }
        }
        return sum
    }

    private static func fileSize(_ url: URL) -> Int64 {
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        return (attrs?[.size] as? NSNumber)?.int64Value ?? 0
    }

    public static func directorySize(_ dir: URL) -> Int64 {
        let fm = FileManager.default
        guard let en = fm.enumerator(at: dir, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey]) else { return 0 }
        var total: Int64 = 0
        for case let url as URL in en {
            if let values = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
               values.isRegularFile == true, let sz = values.fileSize {
                total += Int64(sz)
            }
        }
        return total
    }
}
