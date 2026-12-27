#if os(iOS)
import CryptoKit
import Foundation
import OrZenKit
import Security

/// The phone's own key, from which each Host gets the one it seals notifications with (`PushSeal`).
/// Kept in the keychain, on this phone alone; and, for the Live Activity, in a file of the group its
/// extension shares, left out of backups: while the system draws an activity on a locked phone the
/// keychain answers -25291 (developer.apple.com/forums/thread/857673, iOS 27).
enum PushSealKey {
    static func root() -> Data? { written() ?? stored().root }

    /// The key `host` seals with, for the app to give it. Nil while it cannot be read (the app woken
    /// before the phone is first unlocked): a new one then would take the place of one still good.
    @MainActor
    static func hex(for host: String) -> String? {
        let (kept, missing) = stored()
        guard let root = kept ?? written() ?? (missing ? renew() : nil) else { return nil }
        keep(root)
        return PushSeal.key(root: root, host: host).withUnsafeBytes { $0.map { String(format: "%02x", $0) }.joined() }
    }

    /// A new one, as a machine left or the phone changed groups: what they still have opens nothing.
    @MainActor @discardableResult
    static func renew() -> Data {
        let root = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        let value: [CFString: Any] = [kSecValueData: root, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        if SecItemUpdate(query as CFDictionary, value as CFDictionary) != errSecSuccess {
            SecItemDelete(query as CFDictionary)
            SecItemAdd(query.merging(value) { $1 } as CFDictionary, nil)
        }
        keep(root)
        return root
    }

    private static var query: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: "orzen.push-seal", kSecAttrAccount: "root", kSecAttrAccessGroup: Identity.appGroup]
    }

    private static func stored() -> (root: Data?, missing: Bool) {
        var found: CFTypeRef?
        let status = SecItemCopyMatching(query.merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
        return (status == errSecSuccess ? found as? Data : nil, status == errSecItemNotFound)
    }

    private static func written() -> Data? {
        guard let file, let root = try? Data(contentsOf: file), root.count == 32 else { return nil }
        return root
    }

    private static let folder = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: Identity.appGroup)?
        .appendingPathComponent("push-seal", isDirectory: true)
    private static let file = folder?.appendingPathComponent("root")

    private static func keep(_ root: Data) {
        guard var folder, let file, written() != root else { return }
        // Gone first: were the new one not written, the extensions would go on with the old.
        try? FileManager.default.removeItem(at: file)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // The folder, not the file: each write makes the file anew, without what was set on it.
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        guard (try? folder.setResourceValues(values)) != nil else { return }
        try? root.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
#endif
