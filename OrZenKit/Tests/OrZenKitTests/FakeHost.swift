import CryptoKit
import Darwin
import Foundation
@testable import OrZenKit

final class FakeHost: @unchecked Sendable {
    static let id = "id-1"
    let port: UInt16
    var route: URL { URL(string: "ws://127.0.0.1:\(port)/v2/socket")! }
    private let listener: Int32
    private let helloDelay: TimeInterval
    private let replyDelay: TimeInterval
    private let hello: String
    private let lock = NSLock()
    private var open: [Int32] = []
    private var down = false
    private var presented: [String] = []
    private var shown: (token: String, key: Data)?
    /// The token it knows and the TLS key it is reached by.
    var shows: (token: String, key: Data)? {
        get { lock.withLock { shown } }
        set { lock.withLock { shown = newValue } }
    }
    /// The tokens it was given.
    var tokens: [String] { lock.withLock { presented } }

    init(helloDelay: TimeInterval = 0, replyDelay: TimeInterval = 0) throws {
        self.helloDelay = helloDelay
        self.replyDelay = replyDelay
        hello = try String(contentsOf: ProtocolFixtureTests.fixtures.appendingPathComponent("hello.result.json"), encoding: .utf8)
        (listener, port) = try Self.listen()
        Thread.detachNewThread { [self] in
            while true {
                let client = accept(listener, nil, nil)
                guard client >= 0 else { return }
                var on: Int32 = 1
                setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
                Thread.detachNewThread { self.serve(client) }
            }
        }
    }

    deinit {
        shutdown(listener, SHUT_RDWR)
        close(listener)
    }

    func restart(for seconds: TimeInterval) {
        lock.withLock {
            down = true
            for socket in open {
                Self.send(socket, Self.frame(8, Data([0x03, 0xE9])))
                shutdown(socket, SHUT_RDWR)
            }
            open = []
        }
        DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { self.lock.withLock { self.down = false } }
    }

    private func serve(_ client: Int32) {
        defer { close(client) }
        guard !lock.withLock({ down }), let head = Self.readHead(client) else { return }
        if head.hasPrefix("GET /healthz") {
            let body = "{\"id\":\"\(Self.id)\"}"
            Self.send(client, Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8))
            return
        }
        if head.hasPrefix("POST /v2/prove") {
            struct Asked: Decodable { var nonce: String; var token: String }
            let length = head.lowercased().components(separatedBy: "content-length: ").last.flatMap { Int($0.prefix { $0.isNumber }) } ?? 0
            guard let shows, let asked = Self.read(client, length).flatMap({ try? JSONDecoder().decode(Asked.self, from: $0) }),
                  asked.token == HostTrust.tokenId(shows.token) else { return }
            let digest = SHA256.hash(data: Data(shows.token.utf8)).map { String(format: "%02x", $0) }.joined()
            let code = HMAC<SHA256>.authenticationCode(for: Data("orzen-token/1\n\(Self.id)\n\(asked.nonce)\n\(InviteSeal.base64url(shows.key))".utf8),
                                                       using: SymmetricKey(data: Data(digest.utf8)))
            let body = "{\"hostId\":\"\(Self.id)\",\"proof\":\"\(InviteSeal.base64url(Data(code)))\"}"
            Self.send(client, Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)".utf8))
            return
        }
        if let bearer = head.components(separatedBy: "\r\n").first(where: { $0.lowercased().hasPrefix("authorization: bearer ") }) {
            lock.withLock { presented.append(String(bearer.dropFirst("authorization: bearer ".count))) }
        }
        let header = head.components(separatedBy: "\r\n").first { $0.lowercased().hasPrefix("sec-websocket-key:") }
        guard let key = header?.split(separator: ":", maxSplits: 1).last?.trimmingCharacters(in: .whitespaces) else { return }
        let accept = Data(Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
        Self.send(client, Data("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n".utf8))
        lock.withLock { open.append(client) }
        while let (opcode, payload) = Self.readFrame(client) {
            switch opcode {
            case 9: Self.send(client, Self.frame(10, payload))
            case 1:
                guard let request = try? JSONSerialization.jsonObject(with: payload) as? [String: Any], let id = request["id"] as? Int else { continue }
                let isHello = request["method"] as? String == "hello"
                Thread.sleep(forTimeInterval: isHello ? helloDelay : replyDelay)
                Self.send(client, Self.frame(1, Data("{\"id\":\(id),\"result\":\(isHello ? hello : "null")}".utf8)))
            case 8: return
            default: continue
            }
        }
    }

    private static func listen() throws -> (Int32, UInt16) {
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        var address = sockaddr_in()
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, length) == 0 && Darwin.listen(listener, 16) == 0 && getsockname(listener, $0, &length) == 0 }
        }
        guard listener >= 0, bound else { throw POSIXError(.EADDRNOTAVAIL) }
        return (listener, UInt16(bigEndian: address.sin_port))
    }

    private static func read(_ socket: Int32, _ count: Int) -> Data? {
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: max(count, 1))
        while data.count < count {
            let got = Darwin.read(socket, &buffer, count - data.count)
            guard got > 0 else { return nil }
            data.append(contentsOf: buffer[0..<got])
        }
        return data
    }

    private static func readHead(_ socket: Int32) -> String? {
        var head = Data()
        while !head.suffix(4).elementsEqual("\r\n\r\n".utf8) {
            guard let byte = read(socket, 1), head.count < 16_384 else { return nil }
            // TLS, which a Host answers so when it takes none.
            if head.isEmpty, byte.first == 0x16 {
                send(socket, Data("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n".utf8))
                return nil
            }
            head.append(byte)
        }
        return String(decoding: head, as: UTF8.self)
    }

    private static func readFrame(_ socket: Int32) -> (UInt8, Data)? {
        guard let start = read(socket, 2) else { return nil }
        var length = UInt64(start[1] & 0x7F)
        if length >= 126 {
            guard let extended = read(socket, length == 126 ? 2 : 8) else { return nil }
            length = extended.reduce(0) { $0 << 8 | UInt64($1) }
        }
        guard let mask = read(socket, 4), var payload = read(socket, Int(length)) else { return nil }
        for index in payload.indices { payload[index] ^= mask[(index - payload.startIndex) % 4] }
        return (start[0] & 0x0F, payload)
    }

    private static func frame(_ opcode: UInt8, _ payload: Data) -> Data {
        var frame = Data([0x80 | opcode])
        switch payload.count {
        case ..<126: frame.append(UInt8(payload.count))
        case ..<65_536: frame.append(126); frame.append(contentsOf: [UInt8(payload.count >> 8), UInt8(payload.count & 0xFF)])
        default: frame.append(127); frame.append(contentsOf: (0..<8).reversed().map { UInt8(UInt64(payload.count) >> ($0 * 8) & 0xFF) })
        }
        return frame + payload
    }

    private static func send(_ socket: Int32, _ data: Data) {
        data.withUnsafeBytes { bytes in
            var sent = 0
            while sent < bytes.count {
                let wrote = write(socket, bytes.baseAddress! + sent, bytes.count - sent)
                guard wrote > 0 else { return }
                sent += wrote
            }
        }
    }
}
