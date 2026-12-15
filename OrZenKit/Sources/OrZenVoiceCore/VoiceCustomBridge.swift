import Compression
import CryptoKit
import Foundation
import JavaScriptCore
import Security
import zlib

/// Fast zero-boxing binary conversions between Swift `Data` and JavaScriptCore `Uint8Array` / `ArrayBuffer`.
enum VoiceJSBytes {
    static func makeUint8Array(_ data: Data, in context: JSContext) -> JSValue {
        let ctxRef = context.jsGlobalContextRef!
        var exception: JSValueRef?
        guard let obj = JSObjectMakeTypedArray(ctxRef, kJSTypedArrayTypeUint8Array, data.count, &exception),
              exception == nil else {
            return JSValue(undefinedIn: context)
        }
        if !data.isEmpty, let dest = JSObjectGetTypedArrayBytesPtr(ctxRef, obj, &exception), exception == nil {
            data.copyBytes(to: dest.assumingMemoryBound(to: UInt8.self), count: data.count)
        }
        return JSValue(jsValueRef: obj, in: context)
    }

    static func readData(from value: JSValue?) -> Data? {
        guard let value, !value.isUndefined, !value.isNull,
              let ctxRef = value.context?.jsGlobalContextRef,
              let valRef = value.jsValueRef else { return nil }
        if value.isString, let str = value.toString() {
            return Data(str.utf8)
        }
        var exception: JSValueRef?
        let typedKind = JSValueGetTypedArrayType(ctxRef, valRef, &exception)
        if exception == nil, typedKind != kJSTypedArrayTypeNone {
            if typedKind == kJSTypedArrayTypeArrayBuffer {
                let len = JSObjectGetArrayBufferByteLength(ctxRef, valRef, &exception)
                guard exception == nil else { return nil }
                if len == 0 { return Data() }
                guard let ptr = JSObjectGetArrayBufferBytesPtr(ctxRef, valRef, &exception), exception == nil else { return nil }
                return Data(bytes: ptr, count: len)
            } else {
                let len = JSObjectGetTypedArrayByteLength(ctxRef, valRef, &exception)
                let offset = JSObjectGetTypedArrayByteOffset(ctxRef, valRef, &exception)
                guard exception == nil else { return nil }
                if len == 0 { return Data() }
                guard let ptr = JSObjectGetTypedArrayBytesPtr(ctxRef, valRef, &exception), exception == nil else { return nil }
                return Data(bytes: ptr.advanced(by: offset), count: len)
            }
        }
        return nil
    }
}

/// Standard hashing, HMAC, randomness, and zlib/gzip helpers bridged to custom voice services.
enum VoiceJSCryptoAndZlib {
    static func hash(algorithm: String, data: Data) -> Data? {
        switch algorithm.lowercased() {
        case "sha256", "sha-256":
            return Data(SHA256.hash(data: data))
        case "sha1", "sha-1":
            return Data(Insecure.SHA1.hash(data: data))
        case "md5":
            return Data(Insecure.MD5.hash(data: data))
        default:
            return nil
        }
    }

    static func hmac(algorithm: String, key: Data, data: Data) -> Data? {
        let symKey = SymmetricKey(data: key)
        switch algorithm.lowercased() {
        case "sha256", "sha-256":
            return Data(HMAC<SHA256>.authenticationCode(for: data, using: symKey))
        case "sha1", "sha-1":
            return Data(HMAC<Insecure.SHA1>.authenticationCode(for: data, using: symKey))
        default:
            return nil
        }
    }

    static func randomBytes(count: Int) -> Data {
        let clamped = max(0, min(65_536, count))
        guard clamped > 0 else { return Data() }
        var bytes = [UInt8](repeating: 0, count: clamped)
        _ = SecRandomCopyBytes(kSecRandomDefault, clamped, &bytes)
        return Data(bytes)
    }

    /// Raw RFC 1951 deflate.
    static func deflateRaw(_ data: Data) -> Data? {
        processRawZlib(data, operation: COMPRESSION_STREAM_ENCODE)
    }

    /// Raw RFC 1951 inflate.
    static func inflateRaw(_ data: Data) -> Data? {
        processRawZlib(data, operation: COMPRESSION_STREAM_DECODE)
    }

    /// Standard RFC 1952 gzip compress (using Apple's system libz).
    static func gzipCompress(_ data: Data) -> Data? {
        zlibProcess(data, compress: true, windowBits: MAX_WBITS + 16)
    }

    /// Standard RFC 1952 gzip decompress.
    static func gzipDecompress(_ data: Data) -> Data? {
        zlibProcess(data, compress: false, windowBits: MAX_WBITS + 32)
    }

    /// Standard RFC 1950 zlib compress.
    static func zlibCompress(_ data: Data) -> Data? {
        zlibProcess(data, compress: true, windowBits: MAX_WBITS)
    }

    /// Standard RFC 1950 zlib decompress.
    static func zlibDecompress(_ data: Data) -> Data? {
        zlibProcess(data, compress: false, windowBits: MAX_WBITS)
    }

    private static func processRawZlib(_ data: Data, operation: compression_stream_operation) -> Data? {
        if data.isEmpty, operation == COMPRESSION_STREAM_ENCODE {
            return Data([0x03, 0x00])
        }
        var stream = compression_stream(
            dst_ptr: UnsafeMutablePointer<UInt8>.allocate(capacity: 1),
            dst_size: 0,
            src_ptr: UnsafePointer<UInt8>(bitPattern: 1)!,
            src_size: 0,
            state: nil
        )
        stream.dst_ptr.deallocate()
        guard compression_stream_init(&stream, operation, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
            return nil
        }
        defer { compression_stream_destroy(&stream) }

        let chunkSize = 16_384
        let dstBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: chunkSize)
        defer { dstBuf.deallocate() }

        var output = Data()
        let ok: Bool = data.withUnsafeBytes { rawSrc in
            let srcBase = rawSrc.bindMemory(to: UInt8.self).baseAddress
            stream.src_ptr = srcBase ?? UnsafePointer<UInt8>(bitPattern: 1)!
            stream.src_size = data.count
            let flags = Int32(COMPRESSION_STREAM_FINALIZE.rawValue)
            while true {
                stream.dst_ptr = dstBuf
                stream.dst_size = chunkSize
                let status = compression_stream_process(&stream, flags)
                let written = chunkSize - stream.dst_size
                if written > 0 { output.append(dstBuf, count: written) }
                if status == COMPRESSION_STATUS_END { return true }
                if status == COMPRESSION_STATUS_ERROR { return false }
                if written == 0 && stream.src_size == 0 { return status == COMPRESSION_STATUS_OK }
            }
        }
        return ok ? output : nil
    }

    private static func zlibProcess(_ data: Data, compress: Bool, windowBits: Int32) -> Data? {
        var stream = z_stream()
        let initStatus: Int32
        if compress {
            initStatus = deflateInit2_(
                &stream, Z_DEFAULT_COMPRESSION, Z_DEFLATED, windowBits, 8, Z_DEFAULT_STRATEGY,
                ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size)
            )
        } else {
            initStatus = inflateInit2_(&stream, windowBits, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
        }
        guard initStatus == Z_OK else { return nil }
        defer {
            if compress { deflateEnd(&stream) } else { inflateEnd(&stream) }
        }

        let chunkSize = 16_384
        var outChunk = [UInt8](repeating: 0, count: chunkSize)
        var output = Data()
        let ok: Bool = data.withUnsafeBytes { rawIn in
            stream.next_in = UnsafeMutablePointer<Bytef>(mutating: rawIn.bindMemory(to: Bytef.self).baseAddress)
            stream.avail_in = uInt(data.count)
            while true {
                let status: Int32 = outChunk.withUnsafeMutableBytes { rawOut in
                    stream.next_out = rawOut.bindMemory(to: Bytef.self).baseAddress
                    stream.avail_out = uInt(chunkSize)
                    return compress ? deflate(&stream, Z_FINISH) : inflate(&stream, Z_NO_FLUSH)
                }
                let produced = chunkSize - Int(stream.avail_out)
                if produced > 0 { output.append(outChunk, count: produced) }
                if status == Z_STREAM_END { return true }
                if status != Z_OK && status != Z_BUF_ERROR { return false }
                if produced == 0 && stream.avail_in == 0 { return false }
            }
        }
        return ok ? output : nil
    }
}

/// Manages native `URLSession` HTTP requests and `URLSessionWebSocketTask` connections for a single
/// `VoiceCustomRuntime` instance. All callbacks are delivered onto the runtime's serial JSC queue.
final class VoiceNativeNetwork: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
    private let jsQueue: DispatchQueue
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 300
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    private let lock = NSLock()
    private var nextID: Int = 1
    private var httpTasks: [Int: URLSessionDataTask] = [:]
    private var sockets: [Int: SocketEntry] = [:]

    private final class SocketEntry: @unchecked Sendable {
        let id: Int
        let task: URLSessionWebSocketTask
        var onOpen: (@Sendable (Result<String?, Error>) -> Void)?
        var openTimeout: DispatchWorkItem?
        var onMessage: (@Sendable (Bool, Data?, String?) -> Void)?
        var onClose: (@Sendable (Int, String?) -> Void)?
        var isOpen = false
        var closed = false

        init(id: Int, task: URLSessionWebSocketTask) {
            self.id = id
            self.task = task
        }
    }

    init(jsQueue: DispatchQueue) {
        self.jsQueue = jsQueue
        super.init()
    }

    func httpRequest(
        url urlString: String,
        method: String,
        headers: [String: String],
        body: Data?,
        timeoutMs: Int,
        completion: @escaping @Sendable (Result<(status: Int, headers: [String: String], body: Data), Error>) -> Void
    ) -> Int {
        guard let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            jsQueue.async { completion(.failure(VoiceServiceError("无效的请求地址"))) }
            return 0
        }
        var request = URLRequest(url: url)
        request.httpMethod = method.isEmpty ? "GET" : method.uppercased()
        request.timeoutInterval = max(1, Double(timeoutMs) / 1_000.0)
        for (k, v) in headers {
            request.setValue(v, forHTTPHeaderField: k)
        }
        request.httpBody = body

        let id = allocateID()
        let task = session.dataTask(with: request) { [weak self] data, response, error in
            guard let self else { return }
            self.lock.withLock { _ = self.httpTasks.removeValue(forKey: id) }
            if let error {
                self.jsQueue.async { completion(.failure(error)) }
                return
            }
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 0
            var respHeaders: [String: String] = [:]
            if let all = http?.allHeaderFields {
                for (k, v) in all {
                    let ks = String(describing: k)
                    let vs = String(describing: v)
                    respHeaders[ks] = vs
                    respHeaders[ks.lowercased()] = vs
                }
            }
            let payload = data ?? Data()
            let immutableHeaders = respHeaders
            self.jsQueue.async { completion(.success((status, immutableHeaders, payload))) }
        }
        lock.withLock { httpTasks[id] = task }
        task.resume()
        return id
    }

    func cancelHTTP(_ id: Int) {
        let task = lock.withLock { httpTasks.removeValue(forKey: id) }
        task?.cancel()
    }

    func wsConnect(
        url urlString: String,
        headers: [String: String],
        protocols: [String],
        timeoutMs: Int,
        onOpen: @escaping @Sendable (Result<(id: Int, selectedProtocol: String?), Error>) -> Void,
        onMessage: @escaping @Sendable (Bool, Data?, String?) -> Void,
        onClose: @escaping @Sendable (Int, String?) -> Void
    ) -> Int {
        guard let url = URL(string: urlString),
              let scheme = url.scheme?.lowercased(),
              scheme == "ws" || scheme == "wss" else {
            jsQueue.async { onOpen(.failure(VoiceServiceError("无效的长连接地址"))) }
            return 0
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = max(1, Double(timeoutMs) / 1_000.0)
        var hasSubprotocolHeader = false
        for (k, v) in headers {
            if k.caseInsensitiveCompare("Sec-WebSocket-Protocol") == .orderedSame {
                hasSubprotocolHeader = true
            }
            request.setValue(v, forHTTPHeaderField: k)
        }
        if !protocols.isEmpty, !hasSubprotocolHeader {
            request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
        }

        let id = allocateID()
        let wsTask = session.webSocketTask(with: request)
        wsTask.maximumMessageSize = 16 * 1024 * 1024
        let entry = SocketEntry(id: id, task: wsTask)
        entry.onMessage = onMessage
        entry.onClose = onClose
        entry.onOpen = { result in
            switch result {
            case .success(let proto): onOpen(.success((id, proto)))
            case .failure(let err): onOpen(.failure(err))
            }
        }

        let timeoutWork = DispatchWorkItem { [weak self] in
            self?.failSocketOpen(id: id, error: VoiceServiceError("连接服务器超时"))
        }
        entry.openTimeout = timeoutWork
        lock.withLock { sockets[id] = entry }
        jsQueue.asyncAfter(deadline: .now() + .milliseconds(max(500, timeoutMs)), execute: timeoutWork)
        wsTask.resume()
        return id
    }

    func wsSend(id: Int, data: Data?, text: String?, completion: @escaping @Sendable (Error?) -> Void) {
        let task: URLSessionWebSocketTask? = lock.withLock {
            guard let entry = sockets[id], !entry.closed else { return nil }
            return entry.task
        }
        guard let task else {
            jsQueue.async { completion(VoiceServiceError("连接已关闭")) }
            return
        }
        let message: URLSessionWebSocketTask.Message
        if let data {
            message = .data(data)
        } else {
            message = .string(text ?? "")
        }
        task.send(message) { [weak self] error in
            self?.jsQueue.async { completion(error) }
        }
    }

    func wsClose(id: Int, code: Int = 1000, reason: String? = nil) {
        let entry: SocketEntry? = lock.withLock {
            guard let e = sockets.removeValue(forKey: id) else { return nil }
            e.closed = true
            e.isOpen = false
            return e
        }
        guard let entry else { return }
        entry.openTimeout?.cancel()
        entry.openTimeout = nil
        let closeCode = URLSessionWebSocketTask.CloseCode(rawValue: code) ?? .normalClosure
        entry.task.cancel(with: closeCode, reason: reason.map { Data($0.utf8) })
        if let openCb = entry.onOpen {
            entry.onOpen = nil
            jsQueue.async { openCb(.failure(VoiceServiceError("连接已取消"))) }
        }
        if let closeCb = entry.onClose {
            entry.onClose = nil
            jsQueue.async { closeCb(code, reason) }
        }
    }

    /// Aborts every open HTTP task and WebSocket and invalidates the underlying `URLSession`.
    func invalidateAll() {
        let (tasks, openSockets): ([URLSessionDataTask], [SocketEntry]) = lock.withLock {
            let t = Array(httpTasks.values)
            let s = Array(sockets.values)
            httpTasks.removeAll()
            sockets.removeAll()
            for entry in s { entry.closed = true; entry.isOpen = false }
            return (t, s)
        }
        for t in tasks { t.cancel() }
        for s in openSockets {
            s.openTimeout?.cancel()
            s.task.cancel(with: .normalClosure, reason: nil)
        }
        session.invalidateAndCancel()
    }

    // MARK: URLSessionWebSocketDelegate

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol protocol: String?) {
        let entry = findEntry(for: webSocketTask)
        guard let entry else { return }
        let openCb: (@Sendable (Result<String?, Error>) -> Void)? = lock.withLock {
            guard !entry.closed else { return nil }
            entry.isOpen = true
            entry.openTimeout?.cancel()
            entry.openTimeout = nil
            let cb = entry.onOpen
            entry.onOpen = nil
            return cb
        }
        if let openCb {
            jsQueue.async { openCb(.success(`protocol`)) }
        }
        receiveNext(entry: entry)
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        let reasonStr = reason.flatMap { String(data: $0, encoding: .utf8) }
        handleSocketClosed(task: webSocketTask, code: closeCode.rawValue, reason: reasonStr, error: nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        guard let wsTask = task as? URLSessionWebSocketTask else { return }
        handleSocketClosed(task: wsTask, code: 1006, reason: error?.localizedDescription, error: error)
    }

    private func receiveNext(entry: SocketEntry) {
        entry.task.receive { [weak self] result in
            guard let self else { return }
            let stillActive = self.lock.withLock { !entry.closed }
            guard stillActive else { return }
            switch result {
            case .success(let message):
                let cb = self.lock.withLock { entry.onMessage }
                switch message {
                case .data(let data):
                    self.jsQueue.async { cb?(true, data, nil) }
                case .string(let text):
                    self.jsQueue.async { cb?(false, nil, text) }
                @unknown default:
                    break
                }
                self.receiveNext(entry: entry)
            case .failure(let error):
                self.handleSocketClosed(task: entry.task, code: 1006, reason: error.localizedDescription, error: error)
            }
        }
    }

    private func failSocketOpen(id: Int, error: Error) {
        let entry: SocketEntry? = lock.withLock {
            guard let e = sockets[id], !e.isOpen, !e.closed else { return nil }
            sockets.removeValue(forKey: id)
            e.closed = true
            return e
        }
        guard let entry else { return }
        entry.task.cancel(with: .abnormalClosure, reason: nil)
        if let openCb = entry.onOpen {
            entry.onOpen = nil
            jsQueue.async { openCb(.failure(error)) }
        }
    }

    private func handleSocketClosed(task: URLSessionWebSocketTask, code: Int, reason: String?, error: Error?) {
        let result: (SocketEntry, (@Sendable (Result<String?, Error>) -> Void)?, (@Sendable (Int, String?) -> Void)?)? = lock.withLock {
            guard let pair = sockets.first(where: { $0.value.task === task }) else { return nil }
            let e = pair.value
            sockets.removeValue(forKey: pair.key)
            e.closed = true
            e.isOpen = false
            e.openTimeout?.cancel()
            e.openTimeout = nil
            let openCb = e.onOpen
            let closeCb = e.onClose
            e.onOpen = nil
            e.onClose = nil
            return (e, openCb, closeCb)
        }
        guard let (_, openCb, closeCb) = result else { return }
        if let openCb {
            let err = error ?? VoiceServiceError(reason ?? "连接已关闭")
            jsQueue.async { openCb(.failure(err)) }
        }
        if let closeCb {
            jsQueue.async { closeCb(code, reason) }
        }
    }

    private func findEntry(for task: URLSessionWebSocketTask) -> SocketEntry? {
        lock.withLock { sockets.values.first { $0.task === task } }
    }

    private func allocateID() -> Int {
        lock.withLock {
            let current = nextID
            nextID += 1
            return current
        }
    }
}
