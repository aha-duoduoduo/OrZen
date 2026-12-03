import CryptoKit
import Foundation

/// The push service: every Host sends
/// its events there, and phones register with it. Its address is fixed, since only it holds the
/// team's key to Apple. A phone needs no account there: it makes a secret of its own, registers
/// with it, and tells the machines it pairs with the secret's digest, its key, which their events
/// name it by.
@MainActor
enum PushService {
    static let address = Identity.pushService
    private static let secretAccount = "device"

    #if ORZEN_TEST_HOOKS
    static var disabledForTest: Bool { UserDefaults.standard.bool(forKey: "OrZenNoPushService") }
    #else
    static let disabledForTest = false
    #endif

    /// Each new membership gets its own credential. Earlier registrations used the root value.
    static var existingSecret: String? {
        guard let saved = Keychain.push.read(secretAccount) else { return nil }
        return forMembership(saved)
    }

    static var secret: String {
        if let existingSecret { return existingSecret }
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

    /// What the machines know this device by.
    static var key: String {
        SHA256.hash(data: Data(secret.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
