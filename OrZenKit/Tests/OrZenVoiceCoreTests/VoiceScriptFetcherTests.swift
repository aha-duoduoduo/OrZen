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

        // Valid HTTPS URL (with surrounding whitespace/newlines) succeeds.
        let httpsResult = VoiceScriptFetcher.parseClipboardURL("  https://example.com/voice/plugin.js?token=\(secretToken)\n")
        if case .success(let url) = httpsResult {
            #expect(url.scheme == "https")
            #expect(url.host == "example.com")
        } else {
            Issue.record("expected HTTPS URL to succeed, got \(String(describing: httpsResult))")
        }

        // A GitHub file page is HTML; the plugin is downloaded from its raw address. Folder pages stay as given.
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

        // Loopback HTTP is forbidden in production (default) and allowed only when explicitly opted in.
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
        // Even with allowLoopbackHTTP=true, non-loopback HTTP stays forbidden.
        if case .failure = VoiceScriptFetcher.parseClipboardURL("http://example.com/p.js", allowLoopbackHTTP: true) {
            // ok
        } else {
            Issue.record("non-loopback HTTP must stay rejected even with allowLoopbackHTTP=true")
        }
    }

    @Test func fetchEnforcesHTTPSRedirectsHTMLSizeAndPrivacy() async throws {
        let secret = "TOP_SECRET_QUERY_TOKEN_4242"
        let server = try LocalScriptTestServer()
        defer { server.stop() }

        // 1. Valid script with UTF-8 BOM is fetched, stripped, and passes manifest inspection.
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

        // 3. HTML error page (both by Content-Type and by body prefix) is rejected.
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

        // 4. Oversized chunked payload (> 2 MiB) is aborted cleanly.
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

        // 5. Redirect to non-HTTPS external host is blocked.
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

        // 6. Redirect loop (> 5 hops) is blocked.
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

    @Test func modelSignatureDetectsModelChangesButKeepsScriptOnlyUpdates() throws {
        let v1 = try VoiceCustomRuntime.inspect(source: """
        defineVoiceService({
          name: "S1",
          models: [{ id: "m1", url: "https://example.com/m1.bin", path: "m1.bin", sha256: "\(String(repeating: "a", count: 64))" }],
          fields: [{ key: "apiKey", label: "密钥", type: "secret" }],
          async start() { return { async finish() { return "v1"; } }; }
        });
        """)
        let v1LogicOnly = try VoiceCustomRuntime.inspect(source: """
        defineVoiceService({
          name: "S1 Renamed",
          models: [{ id: "m1", url: "https://example.com/m1.bin", path: "m1.bin", sha256: "\(String(repeating: "a", count: 64))" }],
          fields: [{ key: "apiKey", label: "密钥", type: "secret" }, { key: "lang", label: "语言", type: "text" }],
          async start() { return { async finish() { return "v1b"; } }; }
        });
        """)
        let v2NewModel = try VoiceCustomRuntime.inspect(source: """
        defineVoiceService({
          name: "S1",
          models: [{ id: "m2", url: "https://example.com/m2.bin", path: "m2.bin", sha256: "\(String(repeating: "b", count: 64))" }],
          fields: [{ key: "apiKey", label: "密钥", type: "secret" }],
          async start() { return { async finish() { return "v2"; } }; }
        });
        """)
        let v3NoModel = try VoiceCustomRuntime.inspect(source: """
        defineVoiceService({
          name: "S1",
          fields: [{ key: "apiKey", label: "密钥", type: "secret" }],
          async start() { return { async finish() { return "v3"; } }; }
        });
        """)

        #expect(VoiceModelDownloader.manifestSignature(for: v1) == VoiceModelDownloader.manifestSignature(for: v1LogicOnly))
        #expect(VoiceModelDownloader.manifestSignature(for: v1) != VoiceModelDownloader.manifestSignature(for: v2NewModel))
        #expect(VoiceModelDownloader.manifestSignature(for: v1) != VoiceModelDownloader.manifestSignature(for: v3NoModel))
    }

    /// A new version that keeps the downloads but changes `prepare` (e.g. takes
    /// other files from the same archive) was treated as unchanged, so the new prepare never ran.
    @Test func updateWithChangedPrepareNeedsModelsRedone() throws {
        func script(_ prepareBody: String) -> String {
            """
            defineVoiceService({
              models: [{ id: "m1", url: "https://example.com/m1.tar.gz", path: "m1", extract: "tar.gz" }],
              async prepare(ctx) { \(prepareBody) },
              async start() { return { async finish() { return ""; } }; }
            });
            """
        }
        let old = try VoiceCustomRuntime.inspect(source: script(#"ctx.modelFiles.remove("m1/b");"#))
        let same = try VoiceCustomRuntime.inspect(source: script(#"ctx.modelFiles.remove("m1/b");"#))
        let changed = try VoiceCustomRuntime.inspect(source: script(#"ctx.modelFiles.remove("m1/a");"#))
        #expect(!VoiceModelDownloader.modelsNeedRefresh(from: old, to: same))
        #expect(VoiceModelDownloader.modelsNeedRefresh(from: old, to: changed))
    }

    /// Changing a helper function called by `prepare` must invalidate prepared models when no
    /// `prepareVersion` is declared; declaring `prepareVersion` pins model readiness to that version.
    @Test func prepareHelperChangeInvalidatesModelsUnlessPrepareVersionMatches() throws {
        func withoutVersion(helperReturn: String) -> String {
            """
            function targetFile() { return "\(helperReturn)"; }
            defineVoiceService({
              models: [{ id: "m1", url: "https://example.com/m1.tar.gz", path: "m1", extract: "tar.gz" }],
              async prepare(ctx) { ctx.modelFiles.remove(targetFile()); },
              async start() { return { async finish() { return ""; } }; }
            });
            """
        }
        let oldHelper = try VoiceCustomRuntime.inspect(source: withoutVersion(helperReturn: "m1/a"))
        let newHelper = try VoiceCustomRuntime.inspect(source: withoutVersion(helperReturn: "m1/b"))
        #expect(VoiceModelDownloader.modelsNeedRefresh(from: oldHelper, to: newHelper))
        #expect(VoiceModelDownloader.manifestSignature(for: oldHelper) != VoiceModelDownloader.manifestSignature(for: newHelper))

        func withVersion(_ ver: String, helperReturn: String) -> String {
            """
            function targetFile() { return "\(helperReturn)"; }
            defineVoiceService({
              models: [{ id: "m1", url: "https://example.com/m1.tar.gz", path: "m1", extract: "tar.gz" }],
              prepareVersion: "\(ver)",
              async prepare(ctx) { ctx.modelFiles.remove(targetFile()); },
              async start() { return { async finish() { return ""; } }; }
            });
            """
        }
        let v1a = try VoiceCustomRuntime.inspect(source: withVersion("1", helperReturn: "m1/a"))
        let v1b = try VoiceCustomRuntime.inspect(source: withVersion("1", helperReturn: "m1/b"))
        let v2 = try VoiceCustomRuntime.inspect(source: withVersion("2", helperReturn: "m1/b"))
        #expect(!VoiceModelDownloader.modelsNeedRefresh(from: v1a, to: v1b))
        #expect(VoiceModelDownloader.manifestSignature(for: v1a) == VoiceModelDownloader.manifestSignature(for: v1b))
        #expect(VoiceModelDownloader.modelsNeedRefresh(from: v1b, to: v2))
        #expect(VoiceModelDownloader.manifestSignature(for: v1b) != VoiceModelDownloader.manifestSignature(for: v2))
    }

    /// A version exporting a session object as `start` (not a function that makes
    /// one) passed inspection and replaced a working script; every hold then failed.
    @Test func inspectionRejectsStartThatCannotBeCalled() {
        let objectStart = """
        defineVoiceService({ start: { async finish() { return ""; } } });
        """
        #expect(throws: VoiceServiceError.self) { _ = try VoiceCustomRuntime.inspect(source: objectStart) }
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
            // Send > 2 MiB via chunked encoding without Content-Length to exercise streaming cap.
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
