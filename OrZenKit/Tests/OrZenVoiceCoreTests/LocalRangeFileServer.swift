import Foundation
import Network

final class LocalRangeFileServer: @unchecked Sendable {
    enum Mode: Sendable {
        case normal
        case corruptLastByte
        case dropAfter(Int)
        case ignoreRangeReturn200
        case ignoreIfRangeReturn206
        case delayHeaders(TimeInterval)
        case htmlErrorPage
        case htmlDisguisedAsBinary
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "orzen.voice.range.server")
    private let stateLock = NSLock()
    private var _payload: Data
    private var _etag: String?
    private var _mode: Mode = .normal
    private var _sawRange = false
    private var _sawIfRange: String?
    private(set) var port: UInt16 = 0

    var mode: Mode {
        get { stateLock.withLock { _mode } }
        set { stateLock.withLock { _mode = newValue } }
    }
    var etag: String? {
        get { stateLock.withLock { _etag } }
        set { stateLock.withLock { _etag = newValue } }
    }
    var sawRangeRequest: Bool { stateLock.withLock { _sawRange } }
    var sawIfRangeValue: String? { stateLock.withLock { _sawIfRange } }

    func setPayload(_ data: Data, etag: String? = nil) {
        stateLock.withLock {
            _payload = data
            _etag = etag
        }
    }

    init(payload: Data) throws {
        self._payload = payload
        self.listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success, let bound = listener.port?.rawValue, bound > 0 else {
            throw NSError(domain: "LocalRangeFileServer", code: 1)
        }
        port = bound
    }

    func stop() { listener.cancel() }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        receive(conn, buffer: Data())
    }

    private func receive(_ conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, isComplete, _ in
            guard let self else { return }
            var buf = buffer
            if let data { buf.append(data) }
            guard let endRange = buf.range(of: Data("\r\n\r\n".utf8)) else {
                if !isComplete { self.receive(conn, buffer: buf) }
                return
            }
            let head = String(decoding: buf[..<endRange.lowerBound], as: UTF8.self)
            var rangeStart: Int?
            var ifRange: String?
            for line in head.components(separatedBy: "\r\n") {
                let lower = line.lowercased()
                if lower.hasPrefix("range:") {
                    let v = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                    if v.hasPrefix("bytes="), let dash = v.firstIndex(of: "-") {
                        rangeStart = Int(v[v.index(v.startIndex, offsetBy: 6)..<dash])
                        self.stateLock.withLock { self._sawRange = true }
                    }
                } else if lower.hasPrefix("if-range:") {
                    ifRange = line.dropFirst(9).trimmingCharacters(in: .whitespaces)
                    self.stateLock.withLock { self._sawIfRange = ifRange }
                }
            }

            let (currentPayload, currentETag, currentMode) = self.stateLock.withLock { (self._payload, self._etag, self._mode) }
            let etagLine = currentETag.map { "ETag: \($0)\r\n" } ?? ""
            var body = currentPayload
            switch currentMode {
            case .corruptLastByte:
                if !body.isEmpty { body[body.count - 1] ^= 0xFF }
                let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                self.sendAndClose(conn, head: resp, body: body)
            case .dropAfter(let n):
                let cut = min(n, body.count)
                let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                var packet = Data(resp.utf8)
                packet.append(body.prefix(cut))
                conn.send(content: packet, completion: .contentProcessed { _ in
                    self.queue.asyncAfter(deadline: .now() + 0.15) { conn.cancel() }
                })
            case .ignoreRangeReturn200:
                let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                self.sendAndClose(conn, head: resp, body: body)
            case .ignoreIfRangeReturn206:
                // Deliberately ignores If-Range mismatch and returns 206 with the NEW ETag.
                if let start = rangeStart, start > 0, start < body.count {
                    let slice = Data(body[start...])
                    let resp = "HTTP/1.1 206 Partial Content\r\n\(etagLine)Content-Range: bytes \(start)-\(body.count - 1)/\(body.count)\r\nContent-Length: \(slice.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: slice)
                } else {
                    let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Accept-Ranges: bytes\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: body)
                }
            case .delayHeaders(let delay):
                self.queue.asyncAfter(deadline: .now() + delay) {
                    let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Content-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: body)
                }
            case .htmlErrorPage:
                let html = Data("<html><body>404 Not Found</body></html>".utf8)
                let resp = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(html.count)\r\nConnection: close\r\n\r\n"
                self.sendAndClose(conn, head: resp, body: html)
            case .htmlDisguisedAsBinary:
                let html = Data("  <!DOCTYPE html><html><body>Error</body></html>".utf8)
                let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: \(html.count)\r\nConnection: close\r\n\r\n"
                self.sendAndClose(conn, head: resp, body: html)
            case .normal:
                let allowRange = (ifRange == nil || currentETag == nil || ifRange == currentETag)
                if allowRange, let start = rangeStart, start > 0, start < body.count {
                    let slice = Data(body[start...])
                    let resp = "HTTP/1.1 206 Partial Content\r\n\(etagLine)Content-Range: bytes \(start)-\(body.count - 1)/\(body.count)\r\nContent-Length: \(slice.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: slice)
                } else {
                    let resp = "HTTP/1.1 200 OK\r\n\(etagLine)Accept-Ranges: bytes\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
                    self.sendAndClose(conn, head: resp, body: body)
                }
            }
        }
    }

    private func sendAndClose(_ conn: NWConnection, head: String, body: Data) {
        var packet = Data(head.utf8)
        packet.append(body)
        conn.send(content: packet, completion: .contentProcessed { _ in conn.cancel() })
    }
}
