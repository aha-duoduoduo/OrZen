import Foundation

/// Downloads custom voice recognition service scripts from HTTPS URLs for clipboard import and
/// manual updates. Never caches responses, never stores cookies, validates every redirect hop,
/// enforces a strict size cap, and sanitizes all errors so secret URL query parameters never leak.
public enum VoiceScriptFetcher {
    /// Maximum accepted script size (2 MiB); prevents accidentally downloading multi-hundred-MB
    /// model archives into memory when pasting a wrong link.
    public static let maxScriptBytes = 2 * 1024 * 1024
    private static let maxRedirects = 5

    /// Inspects raw clipboard text.
    /// - Returns `nil` when the clipboard contains ordinary script source (empty, multi-line,
    ///   whitespace-containing, or not starting with a URL scheme).
    /// - Returns `.success(url)` when the clipboard is an accepted URL.
    /// - Returns `.failure(error)` when the clipboard looks like a URL but is invalid or not HTTPS.
    public static func parseClipboardURL(
        _ raw: String,
        allowLoopbackHTTP: Bool = false
    ) -> Result<URL, VoiceServiceError>? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard trimmed.rangeOfCharacter(from: .whitespacesAndNewlines) == nil else { return nil }
        guard looksLikeURL(trimmed) else { return nil }
        guard let url = URL(string: trimmed) else {
            return .failure(VoiceServiceError("链接地址无效"))
        }
        return validateURL(url, allowLoopbackHTTP: allowLoopbackHTTP)
    }

    /// Validates that a script URL uses HTTPS (or loopback HTTP only when explicitly enabled for
    /// local test hooks). Never echoes the URL in error messages.
    public static func validateURL(
        _ url: URL,
        allowLoopbackHTTP: Bool = false
    ) -> Result<URL, VoiceServiceError> {
        guard let scheme = url.scheme?.lowercased() else {
            return .failure(VoiceServiceError("链接地址无效"))
        }
        guard scheme == "https" || scheme == "http" else {
            return .failure(VoiceServiceError("仅支持 HTTPS 链接"))
        }
        guard let host = url.host?.lowercased(), !host.isEmpty else {
            return .failure(VoiceServiceError("链接地址无效"))
        }
        if scheme == "https" {
            return .success(url)
        }
        if allowLoopbackHTTP, isLoopbackHost(host) {
            return .success(url)
        }
        return .failure(VoiceServiceError("仅支持 HTTPS 链接"))
    }

    /// Downloads a script from `url` using an ephemeral, cache-free, cookie-free session.
    /// Only invoked by explicit user actions (clipboard import or manual update).
    public static func fetch(
        url: URL,
        allowLoopbackHTTP: Bool = false
    ) async throws -> String {
        let validated = try validateURL(downloadURL(for: url), allowLoopbackHTTP: allowLoopbackHTTP).get()
        let transfer = ScriptFetchTransfer(allowLoopbackHTTP: allowLoopbackHTTP)
        return try await transfer.fetch(url: validated)
    }

    /// What users copy from GitHub is the file page (`github.com/<owner>/<repo>/blob/<ref>/<path>`),
    /// which is HTML; the file itself is served at `raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>`.
    /// Other links, folder pages included, are fetched as given.
    public static func downloadURL(for url: URL) -> URL {
        guard url.scheme?.lowercased() == "https",
              let host = url.host?.lowercased(), host == "github.com" || host == "www.github.com",
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        var segments = parts.percentEncodedPath.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        guard segments.count >= 5, segments[2] == "blob" else { return url }
        segments.remove(at: 2)
        parts.host = "raw.githubusercontent.com"
        parts.percentEncodedPath = "/" + segments.joined(separator: "/")
        parts.fragment = nil
        return parts.url ?? url
    }

    private static func isLoopbackHost(_ host: String) -> Bool {
        host == "127.0.0.1" || host == "localhost" || host == "::1"
    }

    /// Detects single-line strings that start with `<scheme>://` (plus `file:/` and `data:`),
    /// which can never be valid JavaScript voice service definitions.
    private static func looksLikeURL(_ value: String) -> Bool {
        guard let colon = value.firstIndex(of: ":") else { return false }
        let scheme = value[..<colon]
        guard let first = scheme.first, first.isASCII, first.isLetter else { return false }
        for scalar in scheme.unicodeScalars {
            let ok = (scalar >= "a" && scalar <= "z")
                || (scalar >= "A" && scalar <= "Z")
                || (scalar >= "0" && scalar <= "9")
                || scalar == "+" || scalar == "-" || scalar == "."
            if !ok { return false }
        }
        let after = value[value.index(after: colon)...]
        if after.hasPrefix("//") { return true }
        let lowerScheme = scheme.lowercased()
        if lowerScheme == "file" && after.hasPrefix("/") { return true }
        if lowerScheme == "data" { return true }
        return false
    }

    private final class ScriptFetchTransfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
        private let allowLoopbackHTTP: Bool
        private let lock = NSLock()
        private var session: URLSession?
        private var task: URLSessionDataTask?
        private var continuation: CheckedContinuation<String, Error>?
        private var buffer = Data()
        private var redirectCount = 0
        private var recordedError: Error?
        private var finished = false

        init(allowLoopbackHTTP: Bool) {
            self.allowLoopbackHTTP = allowLoopbackHTTP
        }

        func fetch(url: URL) async throws -> String {
            try Task.checkCancellation()
            var request = URLRequest(url: url)
            request.httpMethod = "GET"
            request.cachePolicy = .reloadIgnoringLocalCacheData
            request.setValue(
                "application/javascript, text/javascript, text/plain;q=0.9, */*;q=0.1",
                forHTTPHeaderField: "Accept"
            )

            let config = URLSessionConfiguration.ephemeral
            config.urlCache = nil
            config.httpCookieStorage = nil
            config.httpShouldSetCookies = false
            config.urlCredentialStorage = nil
            config.requestCachePolicy = .reloadIgnoringLocalCacheData
            config.timeoutIntervalForRequest = 15
            config.timeoutIntervalForResource = 30
            config.waitsForConnectivity = false

            let urlSession = URLSession(configuration: config, delegate: self, delegateQueue: nil)
            let dataTask = urlSession.dataTask(with: request)

            return try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (cont: CheckedContinuation<String, Error>) in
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

        private func cancel() {
            let (t, s, cont): (URLSessionDataTask?, URLSession?, CheckedContinuation<String, Error>?) = lock.withLock {
                let already = finished
                finished = true
                let t = task; task = nil
                let s = session; session = nil
                let c = already ? nil : continuation; continuation = nil
                return (t, s, c)
            }
            t?.cancel()
            s?.invalidateAndCancel()
            cont?.resume(throwing: CancellationError())
        }

        private func finish(with result: Result<String, Error>) {
            let (t, s, cont): (URLSessionDataTask?, URLSession?, CheckedContinuation<String, Error>?) = lock.withLock {
                if finished { return (nil, nil, nil) }
                finished = true
                let t = task; task = nil
                let s = session; session = nil
                let c = continuation; continuation = nil
                return (t, s, c)
            }
            if case .failure = result {
                t?.cancel()
            }
            s?.invalidateAndCancel()
            cont?.resume(with: result)
        }

        private func recordError(_ error: Error) {
            lock.withLock {
                if recordedError == nil { recordedError = error }
            }
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            let hop: Int = lock.withLock {
                if finished { return -1 }
                redirectCount += 1
                return redirectCount
            }
            if hop < 0 {
                completionHandler(nil)
                return
            }
            guard hop <= VoiceScriptFetcher.maxRedirects else {
                recordError(VoiceServiceError("下载重定向次数过多"))
                task.cancel()
                completionHandler(nil)
                return
            }
            guard let targetURL = request.url else {
                recordError(VoiceServiceError("重定向地址无效"))
                task.cancel()
                completionHandler(nil)
                return
            }
            switch VoiceScriptFetcher.validateURL(targetURL, allowLoopbackHTTP: allowLoopbackHTTP) {
            case .failure:
                recordError(VoiceServiceError("重定向目标必须使用 HTTPS"))
                task.cancel()
                completionHandler(nil)
            case .success(let validURL):
                var next = URLRequest(url: validURL)
                next.httpMethod = "GET"
                next.cachePolicy = .reloadIgnoringLocalCacheData
                next.setValue(
                    "application/javascript, text/javascript, text/plain;q=0.9, */*;q=0.1",
                    forHTTPHeaderField: "Accept"
                )
                completionHandler(next)
            }
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            if lock.withLock({ finished }) {
                completionHandler(.cancel)
                return
            }
            guard let http = response as? HTTPURLResponse else {
                recordError(VoiceServiceError("服务器响应无效"))
                completionHandler(.cancel)
                return
            }
            guard (200...299).contains(http.statusCode) else {
                recordError(VoiceServiceError("脚本下载失败（HTTP \(http.statusCode)）"))
                completionHandler(.cancel)
                return
            }
            if let rawCT = http.value(forHTTPHeaderField: "Content-Type") {
                let mime = rawCT.split(separator: ";", maxSplits: 1).first?
                    .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
                if mime == "text/html" || mime == "application/xhtml+xml" {
                    recordError(VoiceServiceError("链接返回了网页而非识别服务脚本"))
                    completionHandler(.cancel)
                    return
                }
            }
            if http.expectedContentLength > Int64(VoiceScriptFetcher.maxScriptBytes) {
                recordError(VoiceServiceError("脚本文件过大（超过 2 MB）"))
                completionHandler(.cancel)
                return
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            let overflow: Bool = lock.withLock {
                if finished { return false }
                if buffer.count + data.count > VoiceScriptFetcher.maxScriptBytes {
                    if recordedError == nil {
                        recordedError = VoiceServiceError("脚本文件过大（超过 2 MB）")
                    }
                    return true
                }
                buffer.append(data)
                return false
            }
            if overflow {
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            let (recorded, payload): (Error?, Data) = lock.withLock {
                (recordedError, buffer)
            }
            if let recorded {
                finish(with: .failure(recorded))
                return
            }
            if let error {
                finish(with: .failure(Self.sanitizeNetworkError(error)))
                return
            }
            guard !payload.isEmpty else {
                finish(with: .failure(VoiceServiceError("下载的脚本内容为空")))
                return
            }
            guard var text = String(data: payload, encoding: .utf8) else {
                finish(with: .failure(VoiceServiceError("下载的内容不是有效的脚本文件")))
                return
            }
            if text.hasPrefix("\u{FEFF}") {
                text.removeFirst()
            }
            let trimmedHead = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedHead.isEmpty else {
                finish(with: .failure(VoiceServiceError("下载的脚本内容为空")))
                return
            }
            let lowerHead = String(trimmedHead.prefix(64)).lowercased()
            if lowerHead.hasPrefix("<!doctype html") || lowerHead.hasPrefix("<html") || lowerHead.hasPrefix("<?xml") {
                finish(with: .failure(VoiceServiceError("链接返回了网页而非识别服务脚本")))
                return
            }
            finish(with: .success(text))
        }

        /// Maps all transport/TLS errors to generic Chinese messages so URLs containing secret
        /// query parameters can never surface via `URLError` descriptions or `userInfo`.
        private static func sanitizeNetworkError(_ error: Error) -> Error {
            if error is CancellationError { return CancellationError() }
            guard let urlError = error as? URLError else {
                return VoiceServiceError("下载脚本失败，请检查链接和网络")
            }
            switch urlError.code {
            case .cancelled:
                return CancellationError()
            case .timedOut:
                return VoiceServiceError("下载脚本超时，请稍后重试")
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .internationalRoamingOff:
                return VoiceServiceError("网络不可用，无法下载脚本")
            case .cannotFindHost, .dnsLookupFailed:
                return VoiceServiceError("无法解析脚本服务器地址")
            case .cannotConnectToHost:
                return VoiceServiceError("无法连接到脚本服务器")
            case .secureConnectionFailed,
                 .serverCertificateUntrusted,
                 .serverCertificateHasBadDate,
                 .serverCertificateHasUnknownRoot,
                 .serverCertificateNotYetValid,
                 .clientCertificateRejected,
                 .clientCertificateRequired,
                 .appTransportSecurityRequiresSecureConnection:
                return VoiceServiceError("安全连接校验失败，无法下载脚本")
            default:
                return VoiceServiceError("下载脚本失败，请检查链接和网络")
            }
        }
    }
}
