import CryptoKit
import Foundation
import OrZenKit

/// One of the owner's machines as the synced list keeps it: what a new device needs to reach it.
struct OwnedMachine: Codable, Equatable, Sendable {
    var hostId: String
    var name: String
    var routes: [String]
    /// The newest of what devices and Hosts say wins.
    var updatedAt: String
}

/// A machine's place among the owner's machines, as its Host tells the owner (`machines.state`):
/// its own key, whether it is enrolled and by which owner's key, where it answers, and the machines
/// it knows, connected or not.
struct MachineState: Decodable, Sendable, Equatable {
    struct Peer: Decodable, Sendable, Equatable {
        var id: String
        var name: String
        var online: Bool
        var routes: [String]
    }

    var hostId: String
    var name: String
    var key: String
    var enrolled: Bool
    var owner: String?
    var routes: [String]
    var machines: [Peer]
    /// The hosts and clients the owner took out: a client drops such a host as it hears of it.
    var revoked: [String]?
}

extension MachineState {
    /// The machines it tells of, for the synced list: its own routes as of now, the others' only to
    /// fill in machines the list does not have yet.
    var owned: [OwnedMachine] {
        let now = ISO8601DateFormatter().string(from: .now)
        return [OwnedMachine(hostId: hostId, name: name, routes: routes, updatedAt: now)]
            + machines.map { OwnedMachine(hostId: $0.id, name: $0.name, routes: $0.routes, updatedAt: "1970-01-01T00:00:00Z") }
    }
}

/// The owner on this device (docs/connection.md). Synced across the owner's Apple ID: the owner's key,
/// which signs a certificate for each machine and device, and the machines. This device's own: its
/// key, its ID and the certificate the owner's key signed for them, with which it comes into every
/// machine (`DeviceSession`). A device whose iCloud Keychain does not sync gets the owner's key by an
/// invitation (`Invite`).
@MainActor
enum Owner {
    private static let ownerPrefix = "owner."
    private static let machinesPrefix = "machines."
    /// Earlier local memberships stored the owner and routes in separate entries.
    private static let localOwnerPrefix = "local-owner."
    private static let localMachinesPrefix = "local-machines."

    // MARK: The owner's, synced

    /// One owner's key, kept under its own ID: two made on two devices never take each other's place
    /// as they sync, and a device with both makes them one (`AppModel.mergeOwners`).
    struct Key: Sendable {
        let id: String
        let key: Curve25519.Signing.PrivateKey
        /// Kept on this device alone (`localOwnerPrefix`).
        var local = false
        var publicKey: String { Owner.publicKey(of: key) }
    }

    nonisolated static func id(of key: Curve25519.Signing.PrivateKey) -> String { String(publicKey(of: key).prefix(16)) }

    /// Every owner's key this device has, but those it left. Read again on `reload()`: iCloud
    /// Keychain may bring one.
    static var keys: [Key] {
        if let joined { return [joined.owner] }
        if let cached { return cached }
        renameOld()
        let left = self.left
        let synced = accounts(synced: true).compactMap { account -> Key? in
            guard account.hasPrefix(ownerPrefix), let key = privateKey(read(account, synced: true)) else { return nil }
            let id = String(account.dropFirst(ownerPrefix.count))
            return left.contains(id) ? nil : Key(id: id, key: key)
        }
        let local = accounts(synced: false).compactMap { account -> Key? in
            guard account.hasPrefix(localOwnerPrefix), let key = privateKey(read(account, synced: false)) else { return nil }
            return Key(id: String(account.dropFirst(localOwnerPrefix.count)), key: key, local: true)
        }
        let found = synced + local.filter { mine in !synced.contains { $0.id == mine.id } }
        cached = found
        return found
    }

    private static var cached: [Key]?

    static func reload() { cached = nil }

    /// The one in use: of several, the one with the most machines, which the others are handed over
    /// to; of as many, the same one on every device.
    static var current: Key? {
        keys.max { a, b in (machines(of: a.id).count, b.id) < (machines(of: b.id).count, a.id) }
    }

    /// The owner's key, when this device has one.
    static var key: Curve25519.Signing.PrivateKey? { current?.key }

    /// The owner's key, made when this device is the owner's first, or when one is needed and there is none.
    static func makeKey() -> Curve25519.Signing.PrivateKey {
        if let key { return key }
        return store(Curve25519.Signing.PrivateKey()).key
    }

    /// A key that came by an invitation: kept with this device's, the machines it brought with it.
    /// `local`: kept on this device alone, as when it left the owner's devices for another's.
    @discardableResult
    static func adopt(_ raw: Data, machines: [OwnedMachine]) throws -> Key {
        let key = try Curve25519.Signing.PrivateKey(rawRepresentation: raw)
        let id = id(of: key)
        let known = keys.first { $0.id == id }
        let kept = known ?? Key(id: id, key: key)
        let ownerAccount = ownerPrefix + id
        let previous = known == nil ? read(ownerAccount, synced: true) : nil
        if known == nil { try writeChecked(raw.base64EncodedString(), ownerAccount, synced: true) }
        do {
            let list = merged(machines, with: self.machines(of: id))
            let (account, synced) = machinesPlace(id)
            try writeChecked(try Self.encoded(list), account, synced: synced)
        } catch {
            if known == nil {
                if let previous { write(previous, ownerAccount, synced: true) }
                else { remove(ownerAccount, synced: true) }
            }
            throw error
        }
        if left.contains(id) { left.remove(id) }
        reload()
        return kept
    }

    /// The keys this device left that iCloud Keychain still brings.
    private static var left: Set<String> {
        get { Set(read("left", synced: false).flatMap { try? JSONDecoder().decode([String].self, from: Data($0.utf8)) } ?? []) }
        set {
            guard let data = try? JSONEncoder().encode(newValue.sorted()) else { return }
            write(String(decoding: data, as: UTF8.self), "left", synced: false)
            reload()
        }
    }

    private static func store(_ key: Curve25519.Signing.PrivateKey) -> Key {
        let kept = Key(id: id(of: key), key: key)
        write(key.rawRepresentation.base64EncodedString(), ownerPrefix + kept.id, synced: true)
        reload()
        return kept
    }

    /// The owner's public key as the Hosts write it.
    nonisolated static func publicKey(of key: Curve25519.Signing.PrivateKey) -> String { base64url(key.publicKey.rawRepresentation) }

    /// The machines of the key in use.
    static var machines: [OwnedMachine] { current.map { machines(of: $0.id) } ?? [] }

    static func machines(of id: String) -> [OwnedMachine] {
        let (account, synced) = machinesPlace(id)
        if let list = read(account, synced: synced).flatMap({ try? JSONDecoder().decode([OwnedMachine].self, from: Data($0.utf8)) }) {
            return list
        }
        return joined.flatMap { $0.owner.id == id ? $0.record.machines : nil } ?? []
    }

    /// Where a key's machines are kept: with it, synced or on this device alone.
    private static func machinesPlace(_ id: String) -> (account: String, synced: Bool) {
        if let joined, joined.owner.id == id { return ("joined-machines." + joined.id, false) }
        return keys.contains { $0.id == id && $0.local } ? (localMachinesPrefix + id, false) : (machinesPrefix + id, true)
    }

    /// Takes what is newer than the list of `owner`'s key (the public key a machine says it is
    /// enrolled by), or of the key in use; whether anything changed.
    @discardableResult
    static func learn(_ entries: [OwnedMachine], owner: String? = nil) -> Bool {
        guard let into = keys.first(where: { $0.publicKey == owner }) ?? current else { return false }
        return learn(entries, into: into.id)
    }

    @discardableResult
    private static func learn(_ entries: [OwnedMachine], into id: String) -> Bool {
        let prior = machines(of: id)
        let next = merged(entries, with: prior)
        guard next != prior else { return false }
        save(next, id)
        return true
    }

    private static func merged(_ entries: [OwnedMachine], with prior: [OwnedMachine]) -> [OwnedMachine] {
        var known = Dictionary(prior.map { ($0.hostId, $0) }) { first, _ in first }
        for entry in entries where !entry.routes.isEmpty {
            if let current = known[entry.hostId], current.updatedAt >= entry.updatedAt { continue }
            known[entry.hostId] = entry
        }
        return known.values.sorted { ($0.name, $0.hostId) < ($1.name, $1.hostId) }
    }

    static func forget(_ hostId: String) {
        guard let current else { return }
        save(machines(of: current.id).filter { $0.hostId != hostId }, current.id)
    }

    /// Hosts removed on this device that no other host has taken out yet: told to each host as it
    /// connects, and kept out of the list meanwhile. On this device alone, under the key in use.
    static var revokingHosts: [String] {
        guard let current, let text = read("revoking-hosts." + current.id, synced: false),
              let list = try? JSONDecoder().decode([String].self, from: Data(text.utf8)) else { return [] }
        return list
    }

    static func revokingHost(_ hostId: String) {
        saveRevokingHosts(revokingHosts.filter { $0 != hostId } + [hostId])
    }

    static func revokedHost(_ hostId: String) {
        let list = revokingHosts
        if list.contains(hostId) { saveRevokingHosts(list.filter { $0 != hostId }) }
    }

    private static func saveRevokingHosts(_ list: [String]) {
        guard let current else { return }
        if list.isEmpty { remove("revoking-hosts." + current.id, synced: false); return }
        if let text = try? encoded(list) { write(text, "revoking-hosts." + current.id, synced: false) }
    }

    private static func save(_ list: [OwnedMachine], _ id: String) {
        guard let data = try? JSONEncoder().encode(list) else { return }
        let (account, synced) = machinesPlace(id)
        write(String(decoding: data, as: UTF8.self), account, synced: synced)
    }

    /// What tells the machines `other` is handed over to `kept` (`machines.handover`): both sign it.
    static func handover(of other: Key, to kept: Key) throws -> JSONValue {
        let body = ["from": other.publicKey, "to": kept.publicKey, "at": ISO8601DateFormatter().string(from: .now)]
        let payload = String(decoding: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), as: UTF8.self)
        return .object([
            "payload": .string(payload),
            "signature": .string(base64url(try other.key.signature(for: Data(payload.utf8)))),
            "countersignature": .string(base64url(try kept.key.signature(for: Data(payload.utf8))))
        ])
    }

    /// `other`, handed over: its machines join the list of the key in use, it goes from every device
    /// of the owner's Apple ID, and this device's certificate is signed again with the key in use.
    static func retire(_ other: Key) {
        guard let current, current.id != other.id else { return }
        learn(machines(of: other.id), into: current.id)
        if other.local {
            remove(localOwnerPrefix + other.id, synced: false)
            remove(localMachinesPrefix + other.id, synced: false)
        } else {
            remove(ownerPrefix + other.id, synced: true)
            remove(machinesPrefix + other.id, synced: true)
        }
        reload()
        certifyHere()
    }

    /// The key kept before keys had IDs, and its machines: under its ID from now on.
    private static func renameOld() {
        guard let text = read("owner", synced: true), let key = privateKey(text) else { return }
        let id = id(of: key)
        write(text, ownerPrefix + id, synced: true)
        if let list = read("machines", synced: true) { write(list, machinesPrefix + id, synced: true) }
        remove("owner", synced: true)
        remove("machines", synced: true)
    }

    private static func privateKey(_ text: String?) -> Curve25519.Signing.PrivateKey? {
        text.flatMap { Data(base64Encoded: $0) }.flatMap { try? Curve25519.Signing.PrivateKey(rawRepresentation: $0) }
    }

    // MARK: This device's own

    /// This device's ID among the owner's devices.
    static var deviceId: String {
        if let joined { return joined.id }
        if let id = read("id", synced: false) { return id }
        let id = UUID().uuidString.lowercased()
        write(id, "id", synced: false)
        return id
    }

    static var deviceKey: Curve25519.Signing.PrivateKey {
        if let joined { return joined.deviceKey }
        if let text = read("key", synced: false), let data = Data(base64Encoded: text), let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: data) { return key }
        let key = Curve25519.Signing.PrivateKey()
        write(key.rawRepresentation.base64EncodedString(), "key", synced: false)
        return key
    }

    /// The certificate this device comes in with, which it signed itself with the owner's key.
    static var certificate: JSONValue? {
        if let joined { return joined.record.certificate }
        return read("certificate", synced: false).flatMap { try? JSONDecoder().decode(JSONValue.self, from: Data($0.utf8)) }
    }

    /// Signs this device's certificate with the key in use when it has none by that key: first, or
    /// once another owner's key came and was made one with it; and again when it says another
    /// platform (an iPad signed as a phone before iPads said so).
    static func certifyHere() {
        guard joined == nil, let current, certificate == nil || read("certificate.owner", synced: false) != current.id || certifiedPlatform != Device.platform,
              let signed = try? deviceCertificate(key: base64url(deviceKey.publicKey.rawRepresentation), deviceId: deviceId, name: Device.name, platform: Device.platform, with: current.key),
              let data = try? JSONEncoder().encode(signed) else { return }
        write(String(decoding: data, as: UTF8.self), "certificate", synced: false)
        write(current.id, "certificate.owner", synced: false)
    }

    private static var certifiedPlatform: String? {
        guard let payload = certificate?["payload"]?.string,
              let body = try? JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any] else { return nil }
        return body["platform"] as? String
    }

    /// A device's certificate: its key is the owner's device's.
    static func deviceCertificate(key: String, deviceId: String, name: String, platform: String, with owner: Curve25519.Signing.PrivateKey) throws -> JSONValue {
        try signed(["kind": "device", "deviceId": deviceId, "name": name, "platform": platform, "key": key, "issuedAt": ISO8601DateFormatter().string(from: .now)], with: owner)
    }

    /// Takes a machine or a device out: what the Hosts pass on (`machines.revoke`).
    static func revocation(of id: String) throws -> JSONValue? {
        guard let key else { return nil }
        return try signed(["revoked": id, "at": ISO8601DateFormatter().string(from: .now)], with: key)
    }

    /// That this device holds its key, for the Host `hostId` that sent `nonce`.
    static func prove(nonce: String, hostId: String) throws -> String {
        base64url(try deviceKey.signature(for: Data("orzen-machines/1:\(nonce):\(hostId)".utf8)))
    }

    /// `{payload, signature}` for what the key says, the payload kept as it was signed.
    static func signed(_ body: [String: String], with key: Curve25519.Signing.PrivateKey) throws -> JSONValue {
        let payload = String(decoding: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), as: UTF8.self)
        let signature = try key.signature(for: Data(payload.utf8))
        return .object(["payload": .string(payload), "signature": .string(base64url(signature))])
    }

    nonisolated static func base64url(_ data: some DataProtocol) -> String {
        Data(data).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }


    // MARK: Where it is kept

    /// The Mac's test copy, and the temporary Hosts of `-OrZenTestMachines`, keep all of it in the
    /// app's settings: a rebuilt copy reading its keychain items would ask on the user's screen, a
    /// synced one would reach the user's other devices, and the test copy's items held machines of
    /// the user's that it once paired with. The test copy is told by its id, so a copy built without
    /// the test hooks keeps to its settings too.
    private static var testing: Bool {
        if Identity.isTestCopy { return true }
        #if ORZEN_TEST_HOOKS
        return UserDefaults.standard.string(forKey: "OrZenTestMachines") != nil
        #else
        return false
        #endif
    }

    private static func read(_ account: String, synced: Bool) -> String? {
        if testing { return UserDefaults.standard.string(forKey: testPrefix + account) }
        return (synced ? Keychain.owner : Keychain.device).read(account)
    }

    @discardableResult
    private static func write(_ value: String, _ account: String, synced: Bool) -> Bool {
        if testing { UserDefaults.standard.set(value, forKey: testPrefix + account); return true }
        return (synced ? Keychain.owner : Keychain.device).write(value, for: account)
    }

    private static func writeChecked(_ value: String, _ account: String, synced: Bool = false) throws {
        guard write(value, account, synced: synced), read(account, synced: synced) == value else { throw storageError }
    }

    private static var storageError: HostErrorBody {
        HostErrorBody(code: "storage", message: String(localized: "无法保存新身份。请解锁设备后重试。"))
    }

    private static func encoded(_ value: some Encodable) throws -> String {
        String(decoding: try JSONEncoder().encode(value), as: UTF8.self)
    }

    private static func remove(_ account: String, synced: Bool) {
        if testing { UserDefaults.standard.removeObject(forKey: testPrefix + account); return }
        (synced ? Keychain.owner : Keychain.device).remove(account)
    }

    /// The synced items' accounts, or this device's own. In tests both are in the settings, told
    /// apart by their names.
    private static func accounts(synced: Bool) -> [String] {
        if testing { return UserDefaults.standard.dictionaryRepresentation().keys.filter { $0.hasPrefix(testPrefix) }.map { String($0.dropFirst(testPrefix.count)) }.sorted() }
        return (synced ? Keychain.owner : Keychain.device).accounts()
    }

    private static let testPrefix = "orzen.test.owner."
}

extension Owner {
    /// One record in the local keychain switches the owner, device identity and starting routes together.
    /// Keeping it separate also leaves the shared keychain for the other clients untouched.
    struct JoinedGroup: Codable {
        let id: String
        let ownerSecret: Data
        let deviceSecret: Data
        let certificate: JSONValue
        let machines: [OwnedMachine]
        let previousDevice: String?
    }

    private struct ActiveGroup {
        let record: JoinedGroup
        let owner: Key
        let deviceKey: Curve25519.Signing.PrivateKey

        init(_ record: JoinedGroup) throws {
            let key = try Curve25519.Signing.PrivateKey(rawRepresentation: record.ownerSecret)
            owner = Key(id: Owner.id(of: key), key: key, local: true)
            deviceKey = try Curve25519.Signing.PrivateKey(rawRepresentation: record.deviceSecret)
            self.record = record
        }

        var id: String { record.id }
    }

    private static var joined: ActiveGroup? = {
        guard let value = read("joined", synced: false),
              let group = try? JSONDecoder().decode(JoinedGroup.self, from: Data(value.utf8)) else { return nil }
        return try? ActiveGroup(group)
    }()

    static var joinedDeviceID: String? { joined?.id }

    /// A claim stays the same for this invitation after a restart. The platform's signatures use
    /// fresh randomness, so use a separate local key for a stable proof of the same recipient.
    static func invitationClaim(for id: String) throws -> String {
        let account = "invite.claim"
        let secret: Data
        if let text = read(account, synced: false), let known = Data(base64Encoded: text), known.count == 32 {
            secret = known
        } else {
            secret = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
            try writeChecked(secret.base64EncodedString(), account)
        }
        let mac = HMAC<SHA256>.authenticationCode(for: Data("orzen-invite/claim:\(id)".utf8), using: SymmetricKey(data: secret))
        return base64url(Data(mac))
    }

    static func stageJoining(_ owner: Curve25519.Signing.PrivateKey, machines: [OwnedMachine], previousDevice: String?) throws -> JoinedGroup {
        let id = UUID().uuidString.lowercased()
        let key = Curve25519.Signing.PrivateKey()
        let certificate = try deviceCertificate(key: base64url(key.publicKey.rawRepresentation), deviceId: id,
                                                name: Device.name, platform: Device.platform, with: owner)
        let group = JoinedGroup(id: id, ownerSecret: owner.rawRepresentation, deviceSecret: key.rawRepresentation,
                                certificate: certificate, machines: machines, previousDevice: previousDevice)
        try writeChecked(try encoded(group), "joined.pending")
        return group
    }

    static func activate(_ group: JoinedGroup) throws {
        let next = try ActiveGroup(group)
        try writeChecked(try encoded(group), "joined")
        let old = joined
        joined = next
        reload()
        if let old { remove("joined-machines." + old.id, synced: false) }
        for account in accounts(synced: false) where account.hasPrefix(localOwnerPrefix) || account.hasPrefix(localMachinesPrefix) {
            remove(account, synced: false)
        }
        for account in ["id", "key", "certificate", "certificate.owner"] { remove(account, synced: false) }
    }

    static func discardStagedGroup() { remove("joined.pending", synced: false) }

    static func previousDeviceRevocation() throws -> (id: String, revocation: JSONValue)? {
        guard let joined, let id = joined.record.previousDevice, read("joined.previous-revoked", synced: false) != id,
              let revocation = try revocation(of: id) else { return nil }
        return (id, revocation)
    }

    static func finishedRevokingPreviousDevice(_ id: String) {
        guard joined?.record.previousDevice == id else { return }
        write(id, "joined.previous-revoked", synced: false)
    }
}

extension DeviceInfo {
    /// Its icon, by the platform it said: a Mac, an iPad, else a phone. An iPad paired before it
    /// said so is known by its name, which the system gives as the model's.
    var symbol: String {
        let platform = (platform ?? "").lowercased()
        return platform.contains("mac") ? "laptopcomputer" : platform.contains("ipad") || name.hasPrefix("iPad") ? "ipad" : "iphone"
    }
}
