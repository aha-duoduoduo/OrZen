import CryptoKit
import Foundation

@MainActor
enum PushService {
    private static let secretAccount = "device"

    #if ORZEN_TEST_HOOKS
    static var disabledForTest: Bool { UserDefaults.standard.bool(forKey: "OrZenNoPushService") }
    static let address = UserDefaults.standard.string(forKey: "OrZenPushService").flatMap(URL.init(string:)) ?? Identity.pushService
    #else
    static let disabledForTest = false
    static let address = Identity.pushService
    #endif

    static var existingSecret: String? {
        guard let saved = Keychain.push.read(secretAccount) else { return nil }
        return forMembership(saved)
    }

    static var secret: String {
        existingSecret ?? newSecret()
    }

    @discardableResult
    static func newSecret() -> String {
        let root = SymmetricKey(size: .bits256).withUnsafeBytes { hex(Data($0)) }
        Keychain.push.write(root, for: secretAccount)
        return forMembership(root)
    }

    private static func forMembership(_ root: String) -> String {
        guard let id = Owner.joinedDeviceID else { return root }
        return hex(HMAC<SHA256>.authenticationCode(for: Data("orzen-push/\(id)".utf8), using: SymmetricKey(data: Data(root.utf8))))
    }

    private static func hex(_ bytes: some Sequence<UInt8>) -> String {
        bytes.map { String(format: "%02x", $0) }.joined()
    }

    static var key: String {
        SHA256.hash(data: Data(secret.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
