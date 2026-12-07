import Foundation
import OrZenKit

/// This device coming into one of the owner's machines with its certificate (docs/connection.md):
/// the Host gives it a value, it signs that and the Host's id with its own key, and gets a token,
/// which it then connects with as with any token.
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
    /// `previous`: the token this device has for the machine, which its record there was paired
    /// under before certificates when it was; the machine drops that record once the new one is used.
    @MainActor
    static func open(routes: [URL], hostId: String?, previous: String?) async throws -> Opened {
        guard let certificate = Owner.certificate else { throw HostErrorBody(code: "forbidden", message: String(localized: "这台设备还不是主人的设备")) }
        let membership = Owner.joinedDeviceID
        var refusal: Error?
        var failure: Error = HostErrorBody(code: "offline", message: String(localized: "没有可用的地址"))
        for route in routes {
            guard let url = await Route.http(route, path: "/v2/session") else { continue }
            let timeout = Route.timeout(route)
            let challenge: Challenge
            do {
                challenge = try JSONDecoder().decode(Challenge.self, from: try await postJSON([:], to: url, timeout: timeout))
            } catch {
                if error is HostErrorBody { refusal = refusal ?? error } else { failure = error }
                continue
            }
            guard membership == Owner.joinedDeviceID else { throw CancellationError() }
            guard hostId == nil || challenge.hostId == hostId else { continue }
            do {
                let proof = try Owner.prove(nonce: challenge.nonce, hostId: challenge.hostId)
                var body: [String: JSONValue] = ["certificate": certificate, "nonce": .string(challenge.nonce), "proof": .string(proof)]
                if let previous { body["previous"] = .string(previous) }
                return try JSONDecoder().decode(Opened.self, from: try await postJSON(body, to: url, timeout: timeout))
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
    /// The HTTP address of `path` on the Host a route reaches, through the tunnel's local end for
    /// one through it; nil when it cannot be reached so.
    @MainActor
    static func http(_ route: URL, path: String) async -> URL? {
        guard let reachable = try? await reachable(route), var parts = URLComponents(url: reachable, resolvingAgainstBaseURL: false) else { return nil }
        parts.scheme = parts.scheme == "wss" ? "https" : "http"
        parts.path = path
        parts.query = nil
        return parts.url
    }
}

/// One small JSON request to a Host; its refusal as the error, which no other route would take back.
func postJSON(_ body: [String: JSONValue], to url: URL, timeout: TimeInterval) async throws -> Data {
    var request = URLRequest(url: url, timeoutInterval: timeout)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    // The Host says why it refused in the app's language.
    request.setValue(HostConnection.language, forHTTPHeaderField: "Accept-Language")
    request.httpBody = try JSONEncoder().encode(body)
    let (data, response) = try await URLSession.shared.data(for: request)
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard (200..<300).contains(status) else {
        struct Refusal: Decodable { var error: HostErrorBody }
        throw (try? JSONDecoder().decode(Refusal.self, from: data))?.error ?? HostErrorBody(code: "invalid", message: String(localized: "请求失败（\(status)）"))
    }
    return data
}
