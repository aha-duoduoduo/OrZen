import CryptoKit
import Foundation

/// What a Host sealed for one phone (`Host/src/extensions/webhooks/sealed.ts`), opened there. The
/// two agree on `Host/protocol/fixtures/push-seal.json`.
public enum PushSeal {
    public struct Notice: Decodable, Equatable, Sendable {
        public var title: String
        public var subtitle: String
        public var body: String
    }

    /// A Live Activity's item. `agents`: `claude 3`, a kind and how many; `from`: the conversation
    /// asking, when it is not the item itself.
    public struct Item: Decodable, Equatable, Sendable {
        public var title: String
        public var icon: String?
        public var from: String?
        public var action: String?
        public var detail: String?
        private var counted: [String]?

        private enum CodingKeys: String, CodingKey {
            case title, icon, from, action, detail
            case counted = "agents"
        }

        public var agents: [String] {
            (counted ?? []).flatMap { entry -> [String] in
                guard let space = entry.lastIndex(of: " "), let count = Int(entry[entry.index(after: space)...]) else { return [] }
                return Array(repeating: String(entry[..<space]), count: min(max(count, 0), 12))
            }
        }
    }

    /// The key one Host seals with, made of the phone's own: no Host can open another's.
    public static func key(root: Data, host: String) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: root), info: Data("orzen-push-seal/1/\(host)".utf8), outputByteCount: 32)
    }

    public static func notice(_ sealed: String, root: Data, route: NotificationRoute) -> Notice? {
        open(sealed, root: root, host: route.hostId, bound: ["notice", route.hostId, route.conversationId, route.kind, route.requestId ?? ""])
    }

    public static func item(_ sealed: String, root: Data, host: String, id: String, request: (id: String, conversation: String, kind: String, answers: [String])?) -> Item? {
        open(sealed, root: root, host: host,
             bound: ["live", host, id, request?.id ?? "", request?.conversation ?? "", request?.kind ?? "", request?.answers.joined(separator: ",") ?? ""])
    }

    /// Nothing when it is another's, of a format not known, or `bound` to something else than what it came with.
    private static func open<T: Decodable>(_ sealed: String, root: Data, host: String, bound: [String]) -> T? {
        guard sealed.hasPrefix("1"), let bytes = Data(base64Encoded: String(sealed.dropFirst())), let box = try? AES.GCM.SealedBox(combined: bytes),
              let text = try? AES.GCM.open(box, using: key(root: root, host: host), authenticating: Data((["orzen-push-seal/1"] + bound).joined(separator: "\n").utf8))
        else { return nil }
        return try? JSONDecoder().decode(T.self, from: text)
    }
}
