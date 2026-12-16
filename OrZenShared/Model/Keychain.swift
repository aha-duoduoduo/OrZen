import Foundation
import Security

/// What this app keeps in the keychain, each kind under a service of its own: the tokens machines
/// gave this device, by machine; this device's secret for the push service; this device's own key
/// and certificate; and, synced to every device of the owner's Apple ID, the owner's key and the
/// machines (`Owner.swift`, docs/connection.md). The app made these items, so reading them asks
/// nothing; the test copy (another bundle id) keeps its own.
struct Keychain: Sendable {
    static let machines = Keychain(service: "machine")
    static let push = Keychain(service: "push")
    static let device = Keychain(service: "device")
    static let voice = Keychain(service: "voice")
    /// Carried by iCloud Keychain to the owner's other devices: the Mac's keychain group is the one
    /// the phone's app has (`OrZenMac/OrZen.entitlements`). A build signed without it cannot write
    /// one, and keeps them on this Mac.
    static let owner = Keychain(service: "owner", synced: true)

    private let service: String
    private let synced: Bool

    private init(service kind: String, synced: Bool = false) {
        service = Identity.bundleID + "." + kind
        self.synced = synced
    }

    enum ReadResult {
        case value(String)
        case missing
        case failed
    }

    func readResult(_ account: String) -> ReadResult {
        var sawMissing = false
        for (index, place) in places.enumerated() {
            var query = query(account, place)
            query[kSecReturnData as String] = true
            query[kSecMatchLimit as String] = kSecMatchLimitOne
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &result)
            if status == errSecSuccess {
                guard let data = result as? Data, let text = String(data: data, encoding: .utf8) else {
                    return .failed
                }
                // Kept on this Mac before it could sync (the owner's key the machines were enrolled
                // with): moved where the owner's other devices get it.
                if index > 0 { move(account, data) }
                return .value(text)
            }
            if status == errSecItemNotFound {
                sawMissing = true
                continue
            }
            if status == errSecMissingEntitlement, !place.isEmpty { continue }
            return .failed
        }
        return sawMissing ? .missing : .failed
    }

    func read(_ account: String) -> String? {
        if case .value(let text) = readResult(account) { return text }
        return nil
    }

    private func move(_ account: String, _ data: Data) {
        guard let synced = places.first else { return }
        var item = query(account, synced)
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else { return }
        SecItemDelete(query(account, [:]) as CFDictionary)
    }

    @discardableResult
    func write(_ value: String, for account: String) -> Bool {
        #if ORZEN_TEST_HOOKS
        if account == "joined.pending", UserDefaults.standard.bool(forKey: "OrZenFailInviteStorage") { return false }
        #endif
        let data = Data(value.utf8)
        for place in places {
            let updated = SecItemUpdate(query(account, place) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
            if updated == errSecSuccess { return true }
            if updated == errSecMissingEntitlement { continue }
            var item = query(account, place)
            item[kSecValueData as String] = data
            item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
            let added = SecItemAdd(item as CFDictionary, nil)
            if added != errSecMissingEntitlement { return added == errSecSuccess }
        }
        return false
    }

    /// The accounts of this kind's items, wherever they are kept.
    func accounts() -> [String] {
        var found: Set<String> = []
        for place in places {
            var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                                        kSecReturnAttributes as String: true, kSecMatchLimit as String: kSecMatchLimitAll]
            query.merge(place) { $1 }
            var result: CFTypeRef?
            guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess, let items = result as? [[String: Any]] else { continue }
            for item in items { if let account = item[kSecAttrAccount as String] as? String { found.insert(account) } }
        }
        return found.sorted()
    }

    @discardableResult
    func remove(_ account: String) -> Bool {
        var deletedAnyPlace = false
        for place in places {
            let status = SecItemDelete(query(account, place) as CFDictionary)
            if status == errSecSuccess || status == errSecItemNotFound {
                deletedAnyPlace = true
                continue
            }
            if status == errSecMissingEntitlement, !place.isEmpty { continue }
            return false
        }
        return deletedAnyPlace
    }

    /// Where an item may be: synced first, for a kind that syncs, then this device's own.
    private var places: [[String: Any]] {
        let own: [String: Any] = [:]
        guard synced else { return [own] }
        return [[kSecAttrSynchronizable as String: true, kSecUseDataProtectionKeychain as String: true], own]
    }

    private func query(_ account: String, _ place: [String: Any]) -> [String: Any] {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
        query.merge(place) { $1 }
        return query
    }
}
