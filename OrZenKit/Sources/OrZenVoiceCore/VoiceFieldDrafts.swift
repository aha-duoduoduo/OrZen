import Foundation

/// Tracks in-progress custom service field edits and per-field save failures so one field saving
/// never clears another field's error, reloading or switching keeps unsaved input of the same
/// field type, and a secret field that failed to load is never mistaken for an intentional clear.
public struct VoiceCustomFieldEditor: Sendable {
    public struct SaveOutcome: Sendable, Equatable {
        public let saved: Bool
        public let changed: Bool

        public init(saved: Bool, changed: Bool) {
            self.saved = saved
            self.changed = changed
        }
    }

    private struct FailedEdit: Sendable {
        let type: VoiceFieldType
        let value: String
        let error: String
    }

    public var values: [String: String] = [:]
    public private(set) var activeServiceID: String?
    private var failures: [String: [String: FailedEdit]] = [:]
    private var unreadableSecrets: [String: Set<String>] = [:]

    public init() {}

    public func error(forField key: String, serviceID: String) -> String? {
        failures[serviceID]?[key]?.error
    }

    public func unsavedValue(forField key: String, serviceID: String) -> String? {
        failures[serviceID]?[key]?.value
    }

    public func firstError(
        in services: [VoiceCustomServiceRecord],
        selected: VoiceCustomServiceRecord?
    ) -> String? {
        if let selected, let msg = serviceError(for: selected, includeServiceName: false) {
            return msg
        }
        for record in services where record.id != selected?.id {
            if let msg = serviceError(for: record, includeServiceName: true) {
                return msg
            }
        }
        return nil
    }

    private func serviceError(for record: VoiceCustomServiceRecord, includeServiceName: Bool) -> String? {
        guard let map = failures[record.id], !map.isEmpty else { return nil }
        for field in record.manifest.fields {
            if let edit = map[field.key], edit.type == field.type {
                let prefix = includeServiceName
                    ? "\(record.manifest.name) · \(field.label)"
                    : field.label
                return prefix.isEmpty ? edit.error : "\(prefix)：\(edit.error)"
            }
        }
        return nil
    }

    @discardableResult
    public mutating func save(
        _ value: String,
        field: VoiceFieldSpec,
        of record: VoiceCustomServiceRecord,
        in registry: VoiceServiceRegistry,
        formatError: (Error) -> String
    ) -> SaveOutcome {
        if activeServiceID == record.id {
            values[field.key] = value
        }
        let normalized = field.type == .secret
            ? value.trimmingCharacters(in: .whitespacesAndNewlines)
            : value
        if field.type == .secret, normalized.isEmpty,
           unreadableSecrets[record.id]?.contains(field.key) == true {
            clearFailure(serviceID: record.id, fieldKey: field.key)
            if activeServiceID == record.id {
                values[field.key] = ""
            }
            return SaveOutcome(saved: true, changed: false)
        }
        let current = registry.fieldRead(serviceID: record.id, field: field)
        switch current {
        case .value(let stored) where normalized == stored:
            clearFailure(serviceID: record.id, fieldKey: field.key)
            clearUnreadable(serviceID: record.id, fieldKey: field.key)
            if activeServiceID == record.id { values[field.key] = stored }
            return SaveOutcome(saved: true, changed: false)
        case .missing where normalized.isEmpty:
            clearFailure(serviceID: record.id, fieldKey: field.key)
            clearUnreadable(serviceID: record.id, fieldKey: field.key)
            if activeServiceID == record.id { values[field.key] = "" }
            return SaveOutcome(saved: true, changed: false)
        default:
            break
        }
        do {
            let changed = try registry.setFieldValue(value, serviceID: record.id, field: field)
            clearFailure(serviceID: record.id, fieldKey: field.key)
            clearUnreadable(serviceID: record.id, fieldKey: field.key)
            if activeServiceID == record.id {
                values[field.key] = field.type == .secret
                    ? normalized
                    : registry.fieldValue(serviceID: record.id, field: field)
            }
            return SaveOutcome(saved: true, changed: changed)
        } catch {
            failures[record.id, default: [:]][field.key] = FailedEdit(
                type: field.type,
                value: value,
                error: formatError(error)
            )
            if activeServiceID == record.id {
                values[field.key] = value
            }
            return SaveOutcome(saved: false, changed: false)
        }
    }

    @discardableResult
    public mutating func flush(
        for record: VoiceCustomServiceRecord,
        in registry: VoiceServiceRegistry,
        formatError: (Error) -> String
    ) -> SaveOutcome {
        guard activeServiceID == record.id else { return SaveOutcome(saved: true, changed: false) }
        var allSaved = true
        var anyChanged = false
        for field in record.manifest.fields {
            guard let value = values[field.key] else { continue }
            let outcome = save(value, field: field, of: record, in: registry, formatError: formatError)
            if !outcome.saved { allSaved = false }
            if outcome.changed { anyChanged = true }
        }
        return SaveOutcome(saved: allSaved, changed: anyChanged)
    }

    public mutating func reload(
        services: [VoiceCustomServiceRecord],
        selected: VoiceCustomServiceRecord?,
        in registry: VoiceServiceRegistry
    ) {
        let validIDs = Set(services.map(\.id))
        failures = failures.filter { validIDs.contains($0.key) }
        unreadableSecrets = unreadableSecrets.filter { validIDs.contains($0.key) }
        for record in services {
            let fieldTypes = Dictionary(uniqueKeysWithValues: record.manifest.fields.map { ($0.key, $0.type) })
            if var map = failures[record.id] {
                map = map.filter { key, edit in fieldTypes[key] == edit.type }
                failures[record.id] = map.isEmpty ? nil : map
            }
            if var unreadable = unreadableSecrets[record.id] {
                unreadable = unreadable.filter { fieldTypes[$0] == .secret }
                unreadableSecrets[record.id] = unreadable.isEmpty ? nil : unreadable
            }
        }
        guard let record = selected else {
            activeServiceID = nil
            values = [:]
            return
        }
        activeServiceID = record.id
        var next: [String: String] = [:]
        for field in record.manifest.fields {
            let current = registry.fieldRead(serviceID: record.id, field: field)
            if let pending = failures[record.id]?[field.key], pending.type == field.type {
                let normalized = field.type == .secret
                    ? pending.value.trimmingCharacters(in: .whitespacesAndNewlines)
                    : pending.value
                switch current {
                case .value(let stored) where normalized == stored:
                    clearFailure(serviceID: record.id, fieldKey: field.key)
                    clearUnreadable(serviceID: record.id, fieldKey: field.key)
                    next[field.key] = stored
                case .missing where normalized.isEmpty:
                    clearFailure(serviceID: record.id, fieldKey: field.key)
                    clearUnreadable(serviceID: record.id, fieldKey: field.key)
                    next[field.key] = ""
                default:
                    next[field.key] = pending.value
                }
            } else {
                switch current {
                case .value(let stored):
                    clearUnreadable(serviceID: record.id, fieldKey: field.key)
                    next[field.key] = stored
                case .missing:
                    clearUnreadable(serviceID: record.id, fieldKey: field.key)
                    next[field.key] = ""
                case .failed:
                    unreadableSecrets[record.id, default: []].insert(field.key)
                    next[field.key] = ""
                }
            }
        }
        values = next
    }

    public mutating func clearActive() {
        activeServiceID = nil
        values = [:]
    }

    public mutating func clearService(_ serviceID: String) {
        failures.removeValue(forKey: serviceID)
        unreadableSecrets.removeValue(forKey: serviceID)
        if activeServiceID == serviceID {
            activeServiceID = nil
            values = [:]
        }
    }

    private mutating func clearFailure(serviceID: String, fieldKey: String) {
        if var map = failures[serviceID] {
            map.removeValue(forKey: fieldKey)
            failures[serviceID] = map.isEmpty ? nil : map
        }
    }

    private mutating func clearUnreadable(serviceID: String, fieldKey: String) {
        if var set = unreadableSecrets[serviceID] {
            set.remove(fieldKey)
            unreadableSecrets[serviceID] = set.isEmpty ? nil : set
        }
    }
}
