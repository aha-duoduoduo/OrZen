import Foundation

/// Attachments, over HTTP on the same machine and port as the socket.
extension HostConnection {
    /// `/v2/attachments` on the same machine and port as the socket.
    private func attachmentsURL(_ id: String? = nil) -> URL? {
        guard var parts = URLComponents(url: address, resolvingAgainstBaseURL: false) else { return nil }
        parts.scheme = parts.scheme == "wss" ? "https" : "http"
        parts.path = "/v2/attachments" + (id.map { "/" + $0 } ?? "")
        parts.query = nil
        return parts.url
    }

    /// Uploads a file for a message; its id goes into `attachmentIds`.
    public func upload(_ data: Data, name: String, type: String, conversationId: String?) async throws -> AttachmentRef {
        let request = try uploadRequest(name: name, type: type, conversationId: conversationId)
        return try uploaded(try await session.upload(for: request, from: data))
    }

    /// A file read from where it is as it goes, for one too large to hold, such as a video.
    public func upload(file: URL, name: String, type: String, conversationId: String?) async throws -> AttachmentRef {
        let request = try uploadRequest(name: name, type: type, conversationId: conversationId)
        return try uploaded(try await session.upload(for: request, fromFile: file))
    }

    private func uploadRequest(name: String, type: String, conversationId: String?) throws -> URLRequest {
        guard var address = attachmentsURL(), let token = token() else { throw HostErrorBody(code: "offline", message: String(localized: "没有连接到这台主机", bundle: .module)) }
        if let conversationId, var parts = URLComponents(url: address, resolvingAgainstBaseURL: false) {
            parts.queryItems = [URLQueryItem(name: "conversationId", value: conversationId)]
            address = parts.url ?? address
        }
        var request = URLRequest(url: address)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(type, forHTTPHeaderField: "Content-Type")
        request.setValue(name.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "file", forHTTPHeaderField: "X-File-Name")
        return request
    }

    private func uploaded(_ result: (Data, URLResponse)) throws -> AttachmentRef {
        let (body, response) = result
        guard (response as? HTTPURLResponse)?.statusCode == 201 else {
            let message = (try? JSONDecoder().decode([String: String].self, from: body))?["error"] ?? String(localized: "上传失败", bundle: .module)
            throw HostErrorBody(code: "invalid", message: message)
        }
        return try JSONDecoder().decode(UploadResult.self, from: body).attachment
    }

    /// An attachment's content, to show it.
    /// Where a player reads an attachment by parts: it sets no headers, so the token is in it.
    public func playable(attachment id: String) -> URL? {
        guard let address = attachmentsURL(id), let token = token(), var parts = URLComponents(url: address, resolvingAgainstBaseURL: false) else { return nil }
        parts.queryItems = [URLQueryItem(name: "token", value: token)]
        return parts.url
    }

    public func download(attachment id: String) async throws -> Data {
        guard let address = attachmentsURL(id), let token = token() else { throw HostErrorBody(code: "offline", message: String(localized: "没有连接到这台主机", bundle: .module)) }
        var request = URLRequest(url: address)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let (body, response) = try await session.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw HostErrorBody(code: "not_found", message: String(localized: "附件不存在", bundle: .module)) }
        return body
    }
}

private struct UploadResult: Decodable { var attachment: AttachmentRef }
