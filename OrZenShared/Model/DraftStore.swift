import Foundation
import OrZenKit

/// What is typed and not yet sent, per conversation, kept on disk so that quitting, a crash or an
/// update does not lose it: the text and the files already on the Host. Written half a second
/// after the last change, and as the app quits or, on the phone, leaves the screen. The Host is
/// told which files wait in a draft, as they come into one and as it is opened again, so it does
/// not take them for uploads never sent (`attachments.hold`).
@MainActor
final class DraftStore {
    static let shared = DraftStore()

    struct Draft: Codable, Equatable {
        var text: String
        var attachments: [AttachmentRef]
        /// Long pastes waiting as tiles; none in drafts kept before they were.
        var pasted: [String]?
    }

    private var drafts: [String: Draft]
    private let url: URL
    private var pending: DispatchWorkItem?

    private init() {
        let folder = SnapshotStore.appFolder
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        url = folder.appendingPathComponent("drafts.json")
        drafts = Self.read(url)
        NotificationCenter.default.addObserver(forName: Device.leavingNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { DraftStore.shared.write() }
        }
    }

    static func newConversationKey(owner: String?, host: String) -> String {
        "new|\(owner ?? "legacy")|\(host)"
    }

    /// The phone used to keep one unscoped draft. Keep it with the current host before changing groups.
    func scopeLegacyNewDraft(to key: String) {
        guard let prior = drafts.removeValue(forKey: "new") else { return }
        if drafts[key] == nil { drafts[key] = prior }
        write()
    }

    func draft(_ key: String) -> Draft? { drafts[key] }

    /// The draft opened again: its files still wait, on `host`.
    func reopen(_ key: String, on host: HostModel?) -> Draft? {
        let draft = drafts[key]
        if let draft, !draft.attachments.isEmpty { host?.holdAttachments(draft.attachments.map(\.id)) }
        return draft
    }

    /// Nothing typed, pasted or added: no draft. Files new to it wait on `host`.
    func set(_ key: String, text: String, attachments: [AttachmentRef], pasted: [String], on host: HostModel?) {
        let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty && pasted.isEmpty
        let next = empty ? nil : Draft(text: text, attachments: attachments, pasted: pasted.isEmpty ? nil : pasted)
        guard drafts[key] != next else { return }
        let known = Set(drafts[key]?.attachments.map(\.id) ?? [])
        let new = attachments.map(\.id).filter { !known.contains($0) }
        if !new.isEmpty { host?.holdAttachments(new) }
        drafts[key] = next
        pending?.cancel()
        let item = DispatchWorkItem { MainActor.assumeIsolated { DraftStore.shared.write() } }
        pending = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: item)
    }

    /// A message come back ahead of the draft kept: its words first, a blank line before the
    /// draft's, its files and pastes before the draft's.
    func putAhead(_ key: String, text: String, attachments: [AttachmentRef], pasted: [String], on host: HostModel?) {
        let kept = drafts[key]
        let later = kept?.text ?? ""
        let joined = text.isEmpty ? later : later.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? text : text + "\n\n" + later
        set(key, text: joined, attachments: attachments + (kept?.attachments ?? []), pasted: pasted + (kept?.pasted ?? []), on: host)
    }

    /// The drafts kept, or none. A file this app cannot read is kept beside, not written over.
    private static func read(_ url: URL) -> [String: Draft] {
        guard let data = try? Data(contentsOf: url) else { return [:] }
        do { return try JSONDecoder().decode([String: Draft].self, from: data) } catch {
            Perf.log.error("drafts not read: \(error.localizedDescription, privacy: .public)")
            let aside = url.deletingPathExtension().appendingPathExtension("unread-\(Int(Date().timeIntervalSince1970)).json")
            try? FileManager.default.moveItem(at: url, to: aside)
            return [:]
        }
    }

    private func write() {
        pending?.cancel()
        pending = nil
        do { try JSONEncoder().encode(drafts).write(to: url, options: .atomic) } catch {
            // Still here in memory: the next change, or leaving, writes them again.
            Perf.log.error("drafts not written: \(error.localizedDescription, privacy: .public)")
        }
    }
}
