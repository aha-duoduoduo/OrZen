import Foundation

/// Validator metadata stored beside `.part` so HTTP Range resumption never stitches different versions.
struct VoiceModelDownloadMeta: Codable {
    var etag: String?
    var lastModified: String?
    var totalBytes: Int64?

    var ifRangeValidator: String? {
        if let etag, !etag.isEmpty, !etag.hasPrefix("W/") { return etag }
        if let lastModified, !lastModified.isEmpty { return lastModified }
        return nil
    }
}

/// Thrown when a server returns 206/416 for a resource whose ETag/Last-Modified/size changed since `.part`.
struct VoiceModelResourceChangedError: Error {}

/// Single resumable HTTP download transfer writing directly into `<id>.part` with immediate cancellation.
final class VoiceModelTransfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let partURL: URL
    let metaURL: URL
    let previousMeta: VoiceModelDownloadMeta?
    let expectedSize: Int64?
    let allowHTML: Bool
    let onProgress: @Sendable (Int64, Int64?) -> Void

    private let lock = NSLock()
    private var fileHandle: FileHandle?
    private var currentBytes: Int64
    private var totalBytes: Int64?
    private var lastEmitTime: CFAbsoluteTime = 0
    private var continuation: CheckedContinuation<Void, Error>?
    private var finished = false
    private var session: URLSession?
    private var task: URLSessionDataTask?
    private var httpError: Error?

    init(
        partURL: URL,
        metaURL: URL,
        previousMeta: VoiceModelDownloadMeta?,
        existingBytes: Int64,
        expectedSize: Int64?,
        allowHTML: Bool,
        onProgress: @escaping @Sendable (Int64, Int64?) -> Void
    ) {
        self.partURL = partURL
        self.metaURL = metaURL
        self.previousMeta = previousMeta
        self.currentBytes = existingBytes
        self.expectedSize = expectedSize
        self.totalBytes = expectedSize
        self.allowHTML = allowHTML
        self.onProgress = onProgress
    }

    func start(url: URL, resumeOffset: Int64) async throws {
        try Task.checkCancellation()
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if resumeOffset > 0 {
            request.setValue("bytes=\(resumeOffset)-", forHTTPHeaderField: "Range")
            if let validator = previousMeta?.ifRangeValidator {
                request.setValue(validator, forHTTPHeaderField: "If-Range")
            }
        }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 3600
        config.waitsForConnectivity = false
        let urlSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
        let dataTask = urlSession.dataTask(with: request)

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                let shouldStart: Bool = lock.withLock {
                    if self.finished || Task.isCancelled {
                        self.finished = true
                        return false
                    }
                    self.session = urlSession
                    self.task = dataTask
                    self.continuation = cont
                    return true
                }
                if shouldStart {
                    dataTask.resume()
                } else {
                    dataTask.cancel()
                    urlSession.invalidateAndCancel()
                    cont.resume(throwing: CancellationError())
                }
            }
        } onCancel: {
            self.cancel()
        }
    }

    func cancel() {
        let (t, s, fh, cont): (URLSessionDataTask?, URLSession?, FileHandle?, CheckedContinuation<Void, Error>?) = lock.withLock {
            let already = finished
            finished = true
            let t = task; task = nil
            let s = session; session = nil
            let fh = fileHandle; fileHandle = nil
            let c = already ? nil : continuation; continuation = nil
            return (t, s, fh, c)
        }
        t?.cancel()
        s?.invalidateAndCancel()
        try? fh?.close()
        cont?.resume(throwing: CancellationError())
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        if lock.withLock({ finished }) {
            completionHandler(.cancel)
            return
        }
        guard let http = response as? HTTPURLResponse else {
            fail(VoiceServiceError("服务器响应无效"))
            completionHandler(.cancel)
            return
        }
        let status = http.statusCode
        if status == 416 {
            if let contentRange = http.value(forHTTPHeaderField: "Content-Range"),
               let slash = contentRange.lastIndex(of: "/"),
               let serverTotal = Int64(contentRange[contentRange.index(after: slash)...]),
               serverTotal > 0, serverTotal != currentBytes {
                fail(VoiceModelResourceChangedError())
            } else {
                completeSuccess()
            }
            completionHandler(.cancel)
            return
        }
        guard status == 200 || status == 206 else {
            fail(VoiceServiceError("模型下载失败（HTTP \(status)）"))
            completionHandler(.cancel)
            return
        }
        if !allowHTML, let rawCT = http.value(forHTTPHeaderField: "Content-Type") {
            let mime = rawCT.split(separator: ";", maxSplits: 1).first?
                .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
            if mime == "text/html" || mime == "application/xhtml+xml" {
                fail(VoiceServiceError("下载地址返回了网页而非模型文件，请检查链接"))
                completionHandler(.cancel)
                return
            }
        }

        let respETag = http.value(forHTTPHeaderField: "ETag")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let respLastMod = http.value(forHTTPHeaderField: "Last-Modified")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let contentLen = http.expectedContentLength > 0 ? http.expectedContentLength : nil
        let parsedRangeTotal: Int64? = {
            guard status == 206,
                  let contentRange = http.value(forHTTPHeaderField: "Content-Range"),
                  let slash = contentRange.lastIndex(of: "/"),
                  let total = Int64(contentRange[contentRange.index(after: slash)...]), total > 0 else {
                return nil
            }
            return total
        }()

        if status == 206, let prev = previousMeta {
            let etagChanged = (prev.etag != nil && respETag != nil && prev.etag != respETag)
            let modChanged = (prev.lastModified != nil && respLastMod != nil && prev.lastModified != respLastMod)
            let sizeChanged = (prev.totalBytes != nil && parsedRangeTotal != nil && prev.totalBytes != parsedRangeTotal)
            if etagChanged || modChanged || sizeChanged {
                fail(VoiceModelResourceChangedError())
                completionHandler(.cancel)
                return
            }
        }

        do {
            let fm = FileManager.default
            try fm.createDirectory(at: partURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            if !fm.fileExists(atPath: partURL.path) {
                fm.createFile(atPath: partURL.path, contents: nil)
            }
            let fh = try FileHandle(forUpdating: partURL)
            var startOffset: Int64 = 0
            if status == 206 {
                startOffset = Int64(try fh.seekToEnd())
            } else {
                try fh.truncate(atOffset: 0)
                startOffset = 0
            }
            let resolvedTotal: Int64?
            if let parsedRangeTotal {
                resolvedTotal = parsedRangeTotal
            } else if let contentLen {
                resolvedTotal = status == 206 ? (startOffset + contentLen) : contentLen
            } else {
                resolvedTotal = expectedSize
            }

            let newMeta = VoiceModelDownloadMeta(
                etag: respETag ?? (status == 206 ? previousMeta?.etag : nil),
                lastModified: respLastMod ?? (status == 206 ? previousMeta?.lastModified : nil),
                totalBytes: resolvedTotal ?? (status == 206 ? previousMeta?.totalBytes : nil)
            )
            if let metaData = try? JSONEncoder().encode(newMeta) {
                try? metaData.write(to: metaURL, options: .atomic)
            }

            let accepted: Bool = lock.withLock {
                if finished { return false }
                self.fileHandle = fh
                self.currentBytes = startOffset
                self.totalBytes = resolvedTotal
                return true
            }
            guard accepted else {
                try? fh.close()
                completionHandler(.cancel)
                return
            }
            onProgress(startOffset, resolvedTotal)
            completionHandler(.allow)
        } catch {
            fail(VoiceServiceError("无法写入模型缓存文件：\(error.localizedDescription)"))
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let result: (Int64, Int64?, Bool)? = lock.withLock {
            guard !finished, let fh = fileHandle else { return nil }
            do {
                try fh.write(contentsOf: data)
            } catch {
                httpError = VoiceServiceError("写入模型文件失败：\(error.localizedDescription)")
                return nil
            }
            currentBytes += Int64(data.count)
            let now = CFAbsoluteTimeGetCurrent()
            let shouldEmit = (now - lastEmitTime) >= 0.1
            if shouldEmit { lastEmitTime = now }
            return (currentBytes, totalBytes, shouldEmit)
        }
        if let (cur, tot, shouldEmit) = result, shouldEmit {
            onProgress(cur, tot)
        } else if lock.withLock({ httpError != nil }) {
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let storedErr = lock.withLock { httpError }
        if let storedErr {
            fail(storedErr)
        } else if let error {
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain && ns.code == NSURLErrorCancelled {
                fail(CancellationError())
            } else {
                fail(VoiceServiceError("模型下载中断：\(error.localizedDescription)"))
            }
        } else {
            let incomplete: Bool = lock.withLock {
                if let expected = totalBytes, expected > 0, currentBytes < expected {
                    return true
                }
                return false
            }
            if incomplete {
                fail(VoiceServiceError("模型下载中断，可继续下载"))
            } else {
                completeSuccess()
            }
        }
    }

    private func completeSuccess() {
        let (fh, s, cont, bytes, total): (FileHandle?, URLSession?, CheckedContinuation<Void, Error>?, Int64, Int64?) = lock.withLock {
            guard !finished else { return (nil, nil, nil, 0, nil) }
            finished = true
            let fh = fileHandle; fileHandle = nil
            let s = session; session = nil
            task = nil
            let c = continuation; continuation = nil
            return (fh, s, c, currentBytes, totalBytes)
        }
        try? fh?.synchronize()
        try? fh?.close()
        s?.finishTasksAndInvalidate()
        if cont != nil {
            onProgress(bytes, total)
            cont?.resume()
        }
    }

    private func fail(_ error: Error) {
        let (fh, s, cont): (FileHandle?, URLSession?, CheckedContinuation<Void, Error>?) = lock.withLock {
            guard !finished else { return (nil, nil, nil) }
            finished = true
            let fh = fileHandle; fileHandle = nil
            let s = session; session = nil
            task = nil
            let c = continuation; continuation = nil
            return (fh, s, c)
        }
        try? fh?.synchronize()
        try? fh?.close()
        s?.invalidateAndCancel()
        cont?.resume(throwing: error)
    }
}
