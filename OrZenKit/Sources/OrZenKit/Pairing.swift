import CryptoKit
import Foundation

/// An invitation to the owner's devices (docs/connection.md): a link `<scheme>://join?s=<secret>&r=<route>…`,
/// also shown as a QR code, the scheme the identity's (`Config/identity.xcconfig`). The device inviting
/// left what the new device takes on the owner's machines (`devices.invite`): the owner's key and
/// machines, sealed with `secret`, which only the link holds. The link names one machine's routes, its
/// tunnel's and one on its own network, short enough for a light QR code; the new device takes it from
/// there (`POST /v2/invite`), once, within ten minutes, and reaches the others by the list it brings.
public struct Invitation: Equatable, Sendable {
    public var routes: [String]
    /// base64url, 32 bytes.
    public var secret: String

    public init(routes: [String], secret: String) {
        self.routes = routes
        self.secret = secret
    }

    /// The link that opens the app on the other device: the routes as they are, `:` and `/` being
    /// plain in a query.
    public func link(scheme: String) -> URL? {
        var parts = URLComponents()
        parts.scheme = scheme
        parts.host = "join"
        parts.queryItems = [URLQueryItem(name: "s", value: secret)] + routes.map { URLQueryItem(name: "r", value: $0) }
        return parts.url
    }

    /// An invitation link with this scheme; nil for one that is not OrZen's.
    public static func parse(_ text: String, scheme: String) -> Invitation? {
        guard let link = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)), link.scheme == scheme, link.host == "join",
              let items = link.queryItems, let secret = items.first(where: { $0.name == "s" })?.value,
              InviteSeal.data(base64url: secret)?.count == 32 else { return nil }
        let routes = items.filter { $0.name == "r" }.compactMap(\.value).filter { !$0.isEmpty }
        return routes.isEmpty ? nil : Invitation(routes: routes, secret: secret)
    }

    /// Under what the machines keep its contents.
    public var id: String? { InviteSeal.data(base64url: secret).map(InviteSeal.id) }
}

/// How an invitation's contents are sealed: the machines keep them under `id`, a hash of the
/// secret, and cannot open them; ChaChaPoly with a key derived from the secret, nonce first.
public enum InviteSeal {
    public static func id(_ secret: Data) -> String {
        base64url(Data(SHA256.hash(data: Data("orzen-invite/id".utf8) + secret)))
    }

    public static func seal(_ plain: Data, secret: Data) throws -> String {
        base64url(try ChaChaPoly.seal(plain, using: key(secret)).combined)
    }

    public static func open(_ sealed: String, secret: Data) throws -> Data {
        guard let combined = data(base64url: sealed) else { throw CryptoKitError.incorrectParameterSize }
        return try ChaChaPoly.open(try ChaChaPoly.SealedBox(combined: combined), using: key(secret))
    }

    private static func key(_ secret: Data) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: secret), info: Data("orzen-invite/key".utf8), outputByteCount: 32)
    }

    public static func base64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    public static func data(base64url text: String) -> Data? {
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }
}
