import CryptoKit
import Foundation

/// The push service: every Host sends
/// its events there, and phones register with it. Its address is fixed, since only it holds the
/// team's key to Apple. A phone needs no account there: it makes a secret of its own, registers
/// with it, and tells the machines it pairs with the secret's digest, its key, which their events
/// name it by.
enum PushService {
    static let address = Identity.pushService
    private static let secretAccount = "device"

    /// This device's secret, made the first time it is asked for.
    static var secret: String {
        if let saved = Keychain.push.read(secretAccount) { return saved }
        var bytes = [UInt8](repeating: 0, count: 32)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        let made = bytes.map { String(format: "%02x", $0) }.joined()
        Keychain.push.write(made, for: secretAccount)
        return made
    }

    /// What the machines know this device by.
    static var key: String {
        SHA256.hash(data: Data(secret.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
