import Foundation
import Network
import OrZenVoiceCore
import Testing

@Suite("OrZenVoiceScriptFetcher")
struct VoiceScriptFetcherTests {
    @Test func clipboardURLParsingAndProtocolEnforcement() {
        let secretToken = "SECRET_CLIPBOARD_PARAM_9918"

        // Multi-line or compact JS scripts must return nil so they go through direct source import.
        #expect(VoiceScriptFetcher.parseClipboardURL("") == nil)
        #expect(VoiceScriptFetcher.parseClipboardURL("   \n  ") == nil)
        #expect(VoiceScriptFetcher.parseClipboardURL("""
        defineVoiceService({
          name: "inline",
          async start() { return { async finish() { return "ok"; } }; }
        });
        """) == nil)
        #expect(VoiceScriptFetcher.parseClipboardURL(
            #"defineVoiceService({name:"x",async start(ctx){await ctx.http.request({url:"https://example.com"})}})"#
        ) == nil)

        let httpsResult = VoiceScriptFetcher.parseClipboardURL("  https://example.com/voice/plugin.js?token=\(secretToken)\n")
        if case .success(let url) = httpsResult {
            #expect(url.scheme == "https")
            #expect(url.host == "example.com")
        } else {
            Issue.record("expected HTTPS URL to succeed, got \(String(describing: httpsResult))")
        }

        let page = URL(string: "https://github.com/owner/repo/blob/main/dir/wechat-cloud.js?token=t#L3")!
        #expect(VoiceScriptFetcher.downloadURL(for: page).absoluteString
                == "https://raw.githubusercontent.com/owner/repo/main/dir/wechat-cloud.js?token=t")
        let folder = URL(string: "https://github.com/owner/repo/tree/main/dir")!
        #expect(VoiceScriptFetcher.downloadURL(for: folder) == folder)

        // Non-HTTPS URLs must be rejected without echoing secret query params.
        let rejected = [
            "http://example.com/plugin.js?token=\(secretToken)",
            "ftp://example.com/plugin.js?token=\(secretToken)",
            "file:///etc/passwd?token=\(secretToken)",
            "file:/etc/passwd",
            "data:text/javascript,defineVoiceService({})",
            "ws://example.com/plugin.js?token=\(secretToken)",
            "https://",
        ]
        for raw in rejected {
            guard let res = VoiceScriptFetcher.parseClipboardURL(raw, allowLoopbackHTTP: false) else {
                Issue.record("expected URL rejection for \(raw), got nil")
                continue
            }
            if case .failure(let err) = res {
                #expect(!err.message.contains(secretToken), "error must never leak secret query param")
            } else {
                Issue.record("expected failure for \(raw)")
            }
        }

        let loopback = "http://127.0.0.1:18080/plugin.js?token=\(secretToken)"
        if case .failure(let err) = VoiceScriptFetcher.parseClipboardURL(loopback, allowLoopbackHTTP: false) {
            #expect(!err.message.contains(secretToken))
        } else {
            Issue.record("loopback HTTP must be rejected when allowLoopbackHTTP is false")
        }
        if case .success(let url) = VoiceScriptFetcher.parseClipboardURL(loopback, allowLoopbackHTTP: true) {
            #expect(url.host == "127.0.0.1")
        } else {
            Issue.record("loopback HTTP should be accepted when allowLoopbackHTTP is true")
        }
        if case .failure = VoiceScriptFetcher.parseClipboardURL("http://example.com/p.js", allowLoopbackHTTP: true) {
        } else {
            Issue.record("non-loopback HTTP must stay rejected even with allowLoopbackHTTP=true")
        }
    }

    @Test func fetchEnforcesHTTPSRedirectsHTMLSizeAndPrivacy() async throws {
        let secret = "TOP_SECRET_QUERY_TOKEN_4242"
        let server = try LocalScriptTestServer()
        defer { server.stop() }

        let okURL = URL(string: "http://127.0.0.1:\(server.port)/valid.js?token=\(secret)")!
        let fetched = try await VoiceScriptFetcher.fetch(url: okURL, allowLoopbackHTTP: true)
        #expect(!fetched.hasPrefix("\u{FEFF}"))
        let manifest = try VoiceCustomRuntime.inspect(source: fetched)
        #expect(manifest.name == "远端测试服务")

        // 2. HTTP 500 fails cleanly without leaking the secret query param.
        do {
            _ = try await VoiceScriptFetcher.fetch(
                url: URL(string: "http://127.0.0.1:\(server.port)/fail500?token=\(secret)")!,
                allowLoopbackHTTP: true
            )
            Issue.record("expected HTTP 500 failure")
        } catch let err as VoiceServiceError {
            #expect(err.message.contains("500"))
            #expect(!err.message.contains(secret))
        }

        for path in ["/html-ct", "/html-body"] {
            do {
                _ = try await VoiceScriptFetcher.fetch(
                    url: URL(string: "http://127.0.0.1:\(server.port)\(path)?token=\(secret)")!,
                    allowLoopbackHTTP: true
                )
                Issue.record("expected HTML rejection for \(path)")
            } catch let err as VoiceServiceError {
                #expect(err.message.contains("网页"))
                #expect(!err.message.contains(secret))
            }
        }

        do {
            _ = try await VoiceScriptFetcher.fetch(
                url: URL(string: "http://127.0.0.1:\(server.port)/oversize?token=\(secret)")!,
                allowLoopbackHTTP: true
            )
            Issue.record("expected oversize rejection")
        } catch let err as VoiceServiceError {
            #expect(err.message.contains("过大") || err.message.contains("2 MB"))
            #expect(!err.message.contains(secret))
        }

        do {
            _ = try await VoiceScriptFetcher.fetch(
                url: URL(string: "http://127.0.0.1:\(server.port)/redirect-insecure?token=\(secret)")!,
                allowLoopbackHTTP: true
            )
            Issue.record("expected insecure redirect rejection")
        } catch let err as VoiceServiceError {
            #expect(err.message.contains("HTTPS"))
            #expect(!err.message.contains(secret))
        }

        do {
            _ = try await VoiceScriptFetcher.fetch(
                url: URL(string: "http://127.0.0.1:\(server.port)/redirect-loop?token=\(secret)")!,
                allowLoopbackHTTP: true
            )
            Issue.record("expected redirect loop rejection")
        } catch let err as VoiceServiceError {
            #expect(err.message.contains("重定向"))
            #expect(!err.message.contains(secret))
        }

        // 7. Transport error (closed port) must never leak secret query parameter.
        let deadPort = server.port
        server.stop()
        do {
            _ = try await VoiceScriptFetcher.fetch(
                url: URL(string: "http://127.0.0.1:\(deadPort)/valid.js?token=\(secret)")!,
                allowLoopbackHTTP: true
            )
            Issue.record("expected transport failure on stopped server")
        } catch let err as VoiceServiceError {
            #expect(!err.message.contains(secret))
            #expect(!err.message.contains("127.0.0.1"))
        }
    }
}

private final class LocalScriptTestServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "orzen.voice.script.fetch.test")
    private(set) var port: UInt16 = 0

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
        }
        listener.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success, let p = listener.port?.rawValue, p > 0 else {
            throw NSError(domain: "LocalScriptTestServer", code: 1)
        }
        port = p
    }

    func stop() { listener.cancel() }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, _, _ in
            guard let self, let data else { conn.cancel(); return }
            let raw = String(decoding: data, as: UTF8.self)
            let firstLine = raw.components(separatedBy: "\r\n").first ?? ""
            let parts = firstLine.split(separator: " ")
            let fullPath = parts.count > 1 ? String(parts[1]) : "/"
            let path = fullPath.split(separator: "?", maxSplits: 1).first.map(String.init) ?? "/"
            self.respond(conn, path: path)
        }
    }

    private func respond(_ conn: NWConnection, path: String) {
        switch path {
        case "/valid.js":
            let js = "\u{FEFF}defineVoiceService({ name: \"远端测试服务\", async start() { return { async finish() { return \"ok\"; } }; } });"
            send(conn, status: "200 OK", contentType: "application/javascript; charset=utf-8", body: Data(js.utf8))
        case "/fail500":
            send(conn, status: "500 Internal Server Error", contentType: "text/plain", body: Data("boom".utf8))
        case "/html-ct":
            send(conn, status: "200 OK", contentType: "text/html; charset=utf-8", body: Data("defineVoiceService({})".utf8))
        case "/html-body":
            send(conn, status: "200 OK", contentType: "text/plain", body: Data("  <!DOCTYPE html><html><body>Login</body></html>".utf8))
        case "/oversize":
            let head = "HTTP/1.1 200 OK\r\nContent-Type: application/javascript\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
            let chunkSize = 256 * 1024
            let chunkBytes = Data(repeating: 0x20, count: chunkSize)
            let chunkHeader = Data(String(format: "%x\r\n", chunkSize).utf8)
            var out = Data(head.utf8)
            for _ in 0..<10 {
                out.append(chunkHeader)
                out.append(chunkBytes)
                out.append(Data("\r\n".utf8))
            }
            out.append(Data("0\r\n\r\n".utf8))
            conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
        case "/redirect-insecure":
            let head = "HTTP/1.1 302 Found\r\nLocation: http://example.com/evil.js\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            conn.send(content: Data(head.utf8), completion: .contentProcessed { _ in conn.cancel() })
        case "/redirect-loop":
            let head = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:\(port)/redirect-loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            conn.send(content: Data(head.utf8), completion: .contentProcessed { _ in conn.cancel() })
        default:
            send(conn, status: "404 Not Found", contentType: "text/plain", body: Data("not found".utf8))
        }
    }

    private func send(_ conn: NWConnection, status: String, contentType: String, body: Data) {
        let head = "HTTP/1.1 \(status)\r\nContent-Type: \(contentType)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
        var full = Data(head.utf8)
        full.append(body)
        conn.send(content: full, completion: .contentProcessed { _ in conn.cancel() })
    }
}
