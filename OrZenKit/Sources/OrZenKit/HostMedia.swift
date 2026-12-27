import AVFoundation
import UniformTypeIdentifiers

extension HostConnection {
    /// A picture's, sound's or video's attachment, read as it plays.
    public func asset(attachment id: String) -> AVURLAsset? {
        guard let token = token(), var parts = attachmentsURL(id).flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: false) }) else { return nil }
        if parts.scheme == "http" {
            parts.queryItems = [URLQueryItem(name: "token", value: token)]
            return parts.url.map { AVURLAsset(url: $0) }
        }
        guard let url = parts.url, let named = URL(string: "orzen-attachment://\(id)") else { return nil }
        // AVFoundation makes its own connections, which take only certificates the system trusts: the
        // bytes come through this one's session instead.
        let asset = AVURLAsset(url: named)
        let reader = AttachmentReader(url: url, token: token, session: session)
        asset.resourceLoader.setDelegate(reader, queue: reader.queue)
        // The loader keeps no hold of its delegate.
        objc_setAssociatedObject(asset, &AttachmentReader.held, reader, .OBJC_ASSOCIATION_RETAIN)
        return asset
    }
}

private final class AttachmentReader: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    nonisolated(unsafe) static var held: UInt8 = 0
    private static let piece: Int64 = 1 << 20

    let queue = DispatchQueue(label: "orzen.attachment-reader")
    private let url: URL
    private let token: String
    private let session: URLSession
    private var reading: [ObjectIdentifier: Task<Void, Never>] = [:]

    init(url: URL, token: String, session: URLSession) {
        self.url = url
        self.token = token
        self.session = session
    }

    func resourceLoader(_ loader: AVAssetResourceLoader, shouldWaitForLoadingOfRequestedResource request: AVAssetResourceLoadingRequest) -> Bool {
        nonisolated(unsafe) let request = request
        reading[ObjectIdentifier(request)] = Task { [weak self] in
            guard let self else { return }
            do {
                try await self.answer(request)
                self.queue.async { self.end(request, nil) }
            } catch {
                self.queue.async { self.end(request, error) }
            }
        }
        return true
    }

    func resourceLoader(_ loader: AVAssetResourceLoader, didCancel request: AVAssetResourceLoadingRequest) {
        reading.removeValue(forKey: ObjectIdentifier(request))?.cancel()
    }

    private func end(_ request: AVAssetResourceLoadingRequest, _ error: Error?) {
        guard reading.removeValue(forKey: ObjectIdentifier(request)) != nil, !request.isCancelled else { return }
        if let error { request.finishLoading(with: error) } else { request.finishLoading() }
    }

    private func answer(_ request: AVAssetResourceLoadingRequest) async throws {
        if let information = request.contentInformationRequest {
            let (_, response) = try await read(0, 2)
            let range = response.value(forHTTPHeaderField: "Content-Range") ?? ""
            guard let size = range.split(separator: "/").last.flatMap({ Int64($0) }) else { throw URLError(.badServerResponse) }
            information.contentType = response.mimeType.flatMap { UTType(mimeType: $0) }?.identifier
            information.contentLength = size
            information.isByteRangeAccessSupported = true
        }
        guard let wanted = request.dataRequest else { return }
        let end = wanted.requestsAllDataToEndOfResource ? Int64.max : wanted.requestedOffset + Int64(wanted.requestedLength)
        var at = wanted.currentOffset
        while at < end {
            try Task.checkCancellation()
            let (data, response) = try await read(at, min(Self.piece, end - at))
            guard !data.isEmpty else { return }
            wanted.respond(with: data)
            at += Int64(data.count)
            if let size = (response.value(forHTTPHeaderField: "Content-Range") ?? "").split(separator: "/").last.flatMap({ Int64($0) }), at >= size { return }
        }
    }

    private func read(_ start: Int64, _ count: Int64) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: url)
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("bytes=\(start)-\(start + count - 1)", forHTTPHeaderField: "Range")
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse, response.statusCode == 206 else { throw URLError(.badServerResponse) }
        return (data, response)
    }
}
