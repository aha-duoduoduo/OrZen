import Foundation
import OrZenKit

enum DeviceSession {
    struct Opened: Decodable {
        struct HostInfo: Decodable { var id: String; var name: String }
        var token: String
        var host: HostInfo
    }

    private struct Challenge: Decodable { var nonce: String; var hostId: String }

    /// Trades the certificate for a token, trying the routes in order. Only the machine's own
    /// refusal is final: at a route where something else answers (another machine's Host, a web
    /// server, the same address on another network), the next is tried (2026-12-07, a Host of no
    /// owner at an invitation's address ended a phone's every try).
    @MainActor
    static func open(routes: [URL], hostId: String?) async throws -> Opened {
        guard let certificate = Owner.certificate else { throw HostErrorBody(code: "forbidden", message: String(localized: "这台设备还不是主人的设备")) }
        let membership = Owner.joinedDeviceID
        var refusal: Error?
        var failure: Error = HostErrorBody(code: "offline", message: String(localized: "没有可用的地址"))
        for route in routes {
            guard let address = try? await Route.reachable(route), let url = Route.http(address, path: "/v2/session") else { continue }
            let timeout = Route.timeout(route)
            var session = URLSession.shared
            defer { if session !== URLSession.shared { session.finishTasksAndInvalidate() } }
            var shown = hostId
            let challenge: Challenge
            do {
                if address.scheme == "wss" {
                    // The token it answers with is for this device alone.
                    let checked = try await HostTrust.check(address, hostId: hostId, token: nil, timeout: timeout)
                    session = HostTrust.session(checked, at: address)
                    shown = checked.hostId
                }
                challenge = try JSONDecoder().decode(Challenge.self, from: try await postJSON([:], to: url, timeout: timeout, session: session))
            } catch {
                if error is HostErrorBody { refusal = refusal ?? error } else { failure = error }
                continue
            }
            guard membership == Owner.joinedDeviceID else { throw CancellationError() }
            guard shown == nil || challenge.hostId == shown else { continue }
            do {
                let proof = try Owner.prove(nonce: challenge.nonce, hostId: challenge.hostId)
                let body: [String: JSONValue] = ["certificate": certificate, "nonce": .string(challenge.nonce), "proof": .string(proof)]
                return try JSONDecoder().decode(Opened.self, from: try await postJSON(body, to: url, timeout: timeout, session: session))
            } catch let error as HostErrorBody {
                throw error
            } catch {
                failure = error
            }
        }
        throw refusal ?? failure
    }
}

extension Route {
    /// The HTTP address of `path` at a reachable address (`reachable`).
    static func http(_ address: URL, path: String) -> URL? {
        guard var parts = URLComponents(url: address, resolvingAgainstBaseURL: false) else { return nil }
        parts.scheme = parts.scheme == "wss" ? "https" : "http"
        parts.path = path
        parts.query = nil
        return parts.url
    }
}

func postJSON(_ body: [String: JSONValue], to url: URL, timeout: TimeInterval, session: URLSession = .shared) async throws -> Data {
    var request = URLRequest(url: url, timeoutInterval: timeout)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(HostConnection.language, forHTTPHeaderField: "Accept-Language")
    request.httpBody = try JSONEncoder().encode(body)
    let (data, response) = try await session.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard (200..<300).contains(status) else {
        struct Refusal: Decodable { var error: HostErrorBody }
        throw (try? JSONDecoder().decode(Refusal.self, from: data))?.error ?? HostErrorBody(code: "invalid", message: String(localized: "请求失败（\(status)）"))
    }
    return data
}
