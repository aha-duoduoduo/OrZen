import Foundation
import OrZenKit

/// What the app asks a machine to do: send, change and delete conversations, go back and branch,
/// files and attachments, subagents, and the settings window's calls.
extension HostModel {
    // MARK: Actions

    /// `queue` waits for the running turn to end; otherwise the message joins it when the agent can take one.
    func send(text: String, attachments: [String] = [], to conversationId: String, queue: Bool = false) async throws {
        try await connected()
        let _: SendResult = try await connection.request("message.send", [
            "requestId": .string(UUID().uuidString), "conversationId": .string(conversationId), "text": .string(text),
            "delivery": queue ? "queue" : "auto",
            "attachmentIds": .array(attachments.map { .string($0) })
        ])
    }

    /// What a turn changed in one file, as a patch.
    func diff(conversationId: String, turnId: String, path: String) async throws -> String {
        let result: DiffResult = try await connection.request("checkpoints.diff", [
            "conversationId": .string(conversationId), "turnId": .string(turnId), "path": .string(path)
        ])
        return result.patch
    }

    func create(text: String, attachments: [String] = [], agent: String, cwd: String?, model: String?, effort: String?,
                fast: Bool = false, permissionMode: String?) async throws -> String {
        var create: [String: JSONValue] = ["agent": .string(agent)]
        create["kind"] = .string(cwd == nil ? "chat" : "project")
        if let cwd { create["cwd"] = .string(cwd) }
        if let model { create["model"] = .string(model) }
        if let effort { create["effort"] = .string(effort) }
        if fast { create["fast"] = .bool(true) }
        if let permissionMode { create["permissionMode"] = .string(permissionMode) }
        try await connected()
        let result: SendResult = try await connection.request("message.send", [
            "requestId": .string(UUID().uuidString), "create": .object(create), "text": .string(text),
            "attachmentIds": .array(attachments.map { .string($0) })
        ])
        return result.conversationId
    }

    // MARK: Files

    func upload(_ data: Data, name: String, type: String, conversationId: String?) async throws -> AttachmentRef {
        try await connection.upload(data, name: name, type: type, conversationId: conversationId)
    }

    func upload(file: URL, name: String, type: String, conversationId: String?) async throws -> AttachmentRef {
        try await connection.upload(file: file, name: name, type: type, conversationId: conversationId)
    }

    func attachment(_ id: String) async throws -> Data {
        try await connected()
        return try await connection.download(attachment: id)
    }

    /// Waits up to 15 seconds for the connection: a transcript kept on this device shows before it,
    /// and the app offers to send while it comes back (`isOffline`). What is cancelled meanwhile
    /// stops waiting and asks nothing.
    private func connected() async throws {
        for _ in 0..<75 where !isConnected { try await Task.sleep(for: .milliseconds(200)) }
    }

    /// A file on this machine, such as an image an agent made: by its path in the conversation's
    /// folder or its full path, read in pieces, up to about `limit`.
    func file(_ path: String, in conversationId: String? = nil, limit: Int = 32 << 20) async throws -> Data {
        try await connected()
        var data = Data()
        var offset = 0
        while true {
            var params: [String: JSONValue] = ["path": .string(path), "offset": .number(Double(offset))]
            if let conversationId { params["conversationId"] = .string(conversationId) }
            let chunk: FileChunk = try await connection.request("files.read", params)
            // A piece that does not decode fails the file, rather than leaving a gap in it.
            guard let piece = Data(base64Encoded: chunk.data) else { throw CocoaError(.fileReadCorruptFile) }
            data.append(piece)
            guard let next = chunk.nextOffset, data.count < limit else { return data }
            offset = next
        }
    }

    /// Changes what a file on this machine says. `base`: the hash of what it said when last read,
    /// so a file changed since is refused (code `conflict`), not written over.
    func write(_ path: String, data: Data, base: String?, in conversationId: String?) async throws {
        try await connected()
        var params: [String: JSONValue] = ["path": .string(path), "data": .string(data.base64EncodedString())]
        if let conversationId { params["conversationId"] = .string(conversationId) }
        if let base { params["baseSha256"] = .string(base) }
        try await connection.send("files.write", params)
    }

    /// A copy on the Host of a file named by a path, which plays by address.
    func kept(_ path: String, in conversationId: String) async throws -> AttachmentRef {
        try await connected()
        guard offers("files.keep") else { throw CocoaError(.featureUnsupported) }
        let result: KeptFile = try await connection.request("files.keep", ["path": .string(path), "conversationId": .string(conversationId)])
        return result.attachment
    }

    /// The pictures in a project folder that may be its own mark, best first; nil when the Host
    /// could not look, as an older one without `files.icon`. `name`: the one given to the
    /// project, whose pictures may be named for it.
    func iconCandidates(_ cwd: String, name: String?) async -> [IconCandidate]? {
        guard (try? await connected()) != nil, offers("files.icon") else { return nil }
        var params: [String: JSONValue] = ["cwd": .string(cwd)]
        if let name { params["name"] = .string(name) }
        let result: IconCandidates? = try? await connection.request("files.icon", params)
        return result?.candidates
    }

    func update(_ conversationId: String, _ patch: [String: JSONValue]) {
        Task { try? await updated(conversationId, patch) }
    }

    /// The same, waited for: what is sent next finds it done.
    func updated(_ conversationId: String, _ patch: [String: JSONValue]) async throws {
        var params = patch
        params["id"] = .string(conversationId)
        try await connection.send("conversation.update", params)
    }

    /// Archived conversations are not in the first sync; the newest come once connected, so the
    /// sidebar's 归档 can list them: all of them when they changed since, or when one is not here.
    func loadArchived() {
        Task {
            let listed = archivedListing ?? store.loadArchivedListing()
            let known = listed.flatMap { listed in listed.ids.allSatisfy { conversations[$0] != nil } ? listed.tag : nil } ?? ""
            let started = ContinuousClock.now
            guard let answer: Tagged<ArchivedPage> = try? await connection.request("conversation.archived", ["limit": 200, "known": .string(known)]) else { return }
            if let page = answer.result {
                for conversation in page.conversations where conversations[conversation.id] == nil { keep(conversation) }
                saveConversations()
                archivedListing = answer.tag.map { .init(tag: $0, ids: page.conversations.map(\.id)) }
                if let archivedListing { store.save(archivedListing) }
            }
            Perf.log.info("archived \(answer.result?.conversations.count ?? 0) unchanged=\(answer.result == nil) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 0))")
            sweepCopies()
        }
    }

    func pin(_ conversationId: String, _ pinned: Bool) {
        update(conversationId, ["pinned": .bool(pinned)])
    }

    func archive(_ conversationId: String, _ archived: Bool) {
        update(conversationId, ["archived": .bool(archived)])
    }

    /// What the conversation notifies of, as the user chose it in its menu.
    func setNotifications(_ conversationId: String, _ choice: NotificationChoice) {
        update(conversationId, ["notifications": .string(choice.rawValue)])
    }

    /// Read or not on every device; `markRead` is for the one being looked at.
    func setRead(_ conversationId: String, _ read: Bool) {
        update(conversationId, ["read": .bool(read)])
    }

    /// Another Harness or model for the conversation: its model, and its agent when the Harness is
    /// another. Waited for, so a message sent next goes with it.
    func changeModel(_ conversation: Conversation, agent: String, model: String?) async throws {
        var patch: [String: JSONValue] = ["model": model.map { .string($0) } ?? .null]
        if agent != conversation.agent { patch["agent"] = .string(agent) }
        try await updated(conversation.id, patch)
    }

    func rename(_ conversationId: String, to title: String) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, title != conversations[conversationId]?.title else { return }
        update(conversationId, ["title": .string(title)])
    }

    /// Deletes the conversation and its subagents on every device, and each agent's own record of
    /// their sessions; a running one is refused.
    func delete(_ conversationId: String) async throws {
        try await connection.send("conversation.delete", ["id": .string(conversationId)])
    }

    /// Moves the conversation to another folder on its machine, its agents' sessions with it. The
    /// agents whose sessions could not go along.
    func move(_ conversationId: String, to cwd: String) async throws -> [String] {
        let result: MoveResult = try await connection.request("conversation.move", ["id": .string(conversationId), "cwd": .string(cwd)])
        return result.failed
    }

    /// Moves the conversation to a folder on another machine, by its Host's id; the Host there
    /// fetches it, and it is deleted here. `agent`: the one it runs on there, when that machine
    /// has not its own (`substitutes`).
    func transfer(_ conversationId: String, to machine: String, cwd: String, agent: String? = nil) async throws {
        var params: [String: JSONValue] = ["conversationId": .string(conversationId), "machine": .string(machine), "cwd": .string(cwd)]
        if let agent { params["agent"] = .string(agent) }
        try await connection.send("moves.transfer", params, timeout: .seconds(30 * 60))
    }

    /// What a conversation on `agent` could run on here once moved: nil when this machine has that
    /// agent (or has not said yet which it has), else the ones it has, one to choose. Claude Code
    /// is on one machine only, so its conversations always need one elsewhere.
    func substitutes(for agent: String) -> [AgentInfo]? {
        guard !agents.isEmpty else { return nil }
        let usable = agents.filter(\.available)
        return usable.contains { $0.id == agent } ? nil : usable
    }

    /// The projects lately worked in on this machine, by name, the one a conversation is in left out.
    func projectsToMoveTo(from cwd: String) -> [String] {
        var seen: Set<String> = [cwd]
        return conversations.values.filter { $0.isProject && $0.parentId == nil && $0.archivedAt == nil }
            .sorted { $0.activityAt > $1.activityAt }
            .compactMap { seen.insert($0.projectPath).inserted ? $0.projectPath : nil }
            .prefix(12)
            .sorted { placeName($0).localizedStandardCompare(placeName($1)) == .orderedAscending }
    }

    /// Deletes every conversation started in a project's folder, as `delete` does, and what this
    /// app keeps for the project: its name. The folder stays.
    func deleteProject(_ cwd: String) async throws {
        try await connection.send("project.delete", ["cwd": .string(cwd)])
        renameProject(cwd, to: "")
    }

    // MARK: Rewinding and branching

    /// Goes back to before a turn: it and the turns after it are rewound; with `text`, that is sent
    /// in its place.
    func rewind(_ conversationId: String, turnId: String, text: String?, attachments: [String]) async throws {
        var params: [String: JSONValue] = ["id": .string(conversationId), "turnId": .string(turnId)]
        if let text {
            params["text"] = .string(text)
            params["attachmentIds"] = .array(attachments.map { .string($0) })
        }
        try await connected()
        try await connection.send("conversation.rewind", params)
    }

    /// A new conversation with everything up to and including this turn; the original stays.
    func fork(_ conversationId: String, through turnId: String) async throws -> Conversation {
        let conversation: Conversation = try await connection.request("conversation.fork", [
            "id": .string(conversationId), "throughTurnId": .string(turnId)
        ])
        keep(conversation)
        return conversation
    }

    /// When each of the agent's slash commands was last sent, in milliseconds; empty when this
    /// Host does not keep it.
    func recentCommands(agent: String) async -> [String: Double] {
        struct Recent: Decodable { var used: [String: Double] }
        guard offers("commands.recent") else { return [:] }
        let params: [String: JSONValue] = ["agent": .string(agent)]
        let result: Recent? = try? await connection.request("commands.recent", params)
        return result?.used ?? [:]
    }

    /// Words put into Chinese by the translation plugin on this machine; `conversationId` keeps
    /// the copy with that conversation's records on the machine that has it.
    func translate(_ text: String, conversationId: String?) async throws -> String {
        struct Translated: Decodable { var text: String }
        var params: [String: JSONValue] = ["text": .string(text)]
        if let conversationId { params["conversationId"] = .string(conversationId) }
        let result: Translated = try await connection.request("translate.text", params)
        return result.text
    }

    /// Paragraphs put into Chinese in one request, in the same order.
    func translate(batch texts: [String], conversationId: String?) async throws -> [String] {
        struct Translated: Decodable { var texts: [String] }
        var params: [String: JSONValue] = ["texts": .array(texts.map(JSONValue.string))]
        if let conversationId { params["conversationId"] = .string(conversationId) }
        let result: Translated = try await connection.request("translate.batch", params)
        return result.texts
    }

    /// The files the conversation changed from this turn on that putting back would change: none
    /// where the Host keeps no snapshots (snapshots not on, none for this folder or this turn, or
    /// cleared away); any other trouble is thrown, for the person to be told rather than the
    /// conversation going back without its files.
    func restorePreview(_ conversationId: String, turnId: String) async throws -> [CheckpointFile] {
        guard offers("checkpoints.restore") else { return [] }
        do {
            let result: RestoreResult = try await connection.request("checkpoints.restore", [
                "conversationId": .string(conversationId), "turnId": .string(turnId)
            ])
            return result.files
        } catch let error as HostErrorBody where ["not_found", "unsupported"].contains(error.code) {
            return []
        }
    }

    /// What putting the folder back would do to one file, as a patch, and whether it was cut short;
    /// nil where the Host cannot tell.
    func restorePatch(_ conversationId: String, turnId: String, path: String) async -> (patch: String, truncated: Bool)? {
        let result: RestorePatch? = try? await connection.request("checkpoints.restore", [
            "conversationId": .string(conversationId), "turnId": .string(turnId), "previewPath": .string(path)
        ])
        return result?.patch.map { ($0, result?.truncated == true) }
    }

    /// The turns going back to before this one rewinds, from it on, as the Host lists them; nil
    /// from a Host that does not list them.
    func rewoundTurns(_ conversationId: String, from turnId: String) async -> [RewoundTurn]? {
        guard offers("conversation.rewindPreview") else { return nil }
        let result: RewoundTurns? = try? await connection.request("conversation.rewindPreview", [
            "id": .string(conversationId), "turnId": .string(turnId)
        ])
        return result?.turns
    }

    /// Goes back to before the turn and puts back the files of `paths`, those the person was
    /// shown, in one request, so neither happens without the other; a Host without that does the
    /// two one after the other.
    func startOver(_ conversationId: String, turnId: String, restoring paths: [String], text: String?, attachments: [String]) async throws {
        guard !paths.isEmpty else { return try await rewind(conversationId, turnId: turnId, text: text, attachments: attachments) }
        let files: JSONValue = .array(paths.map { .string($0) })
        guard offers("checkpoints.startOver") else {
            let _: RestoreResult = try await connection.request("checkpoints.restore", [
                "conversationId": .string(conversationId), "turnId": .string(turnId), "confirm": true, "paths": files
            ])
            return try await rewind(conversationId, turnId: turnId, text: text, attachments: attachments)
        }
        var params: [String: JSONValue] = ["conversationId": .string(conversationId), "turnId": .string(turnId), "paths": files]
        if let text {
            params["text"] = .string(text)
            params["attachmentIds"] = .array(attachments.map { .string($0) })
        }
        try await connected()
        try await connection.send("checkpoints.startOver", params)
    }

    // MARK: Notifications

    /// What to tell of a conversation that came to need you, failed or finished, and the request
    /// waiting in it. What waits, or why it failed, is read from the conversation; without it the
    /// notice still goes, in fewer words.
    func notice(_ attention: Attention, for conversation: Conversation) async -> (notice: AttentionNotice, request: Item?)? {
        let details: WatchResult? = attention.needsDetails
            ? try? await connection.request("conversation.open", ["id": .string(conversation.id), "limit": 1]) : nil
        let request = details.flatMap { ($0.items + ($0.requests ?? [])).last { $0.kind == "request" && $0.status == "pending" } }
        let failure = details?.turns.last(where: { $0.status == "failed" })?.failure
        let resumes = details?.tasks?.contains { $0.kind.hasSuffix(".resume") && $0.status == "scheduled" } ?? false
        return attention.notice(conversation: conversation, request: request, failure: failure, resumes: resumes).map { ($0, request) }
    }

    // MARK: Team

    /// A project's task board and who is releasing it (`Team.swift`).
    func team(_ cwd: String) async throws -> TeamBoard {
        try await connected()
        return try await connection.request("relay.team", ["cwd": .string(cwd)])
    }

    /// The name a conversation made the coordinator of the project in `cwd` takes, as the user
    /// chose in the settings; the project's name with “协调” after it when the Host cannot say.
    func coordinatorName(_ cwd: String) async -> String {
        if let name = try? await team(cwd).coordinatorName, !name.isEmpty { return name }
        return String(localized: "\(placeName(cwd)) 协调")
    }

    /// Gives a conversation its role, or takes it away with an empty one; a coordinator is the
    /// only one of its project, and one given no name the Host names after its project.
    func setRole(_ conversationId: String, role: String, coordinator: Bool) async throws {
        try await connected()
        let role = role.trimmingCharacters(in: .whitespacesAndNewlines)
        try await connection.send("relay.setRole", [
            "conversationId": .string(conversationId), "role": .string(role), "coordinator": .bool(coordinator)
        ])
    }

    func setTaskStatus(_ cwd: String, taskId: String, status: String) async throws {
        try await connected()
        try await connection.send("relay.updateTask", ["cwd": .string(cwd), "taskId": .string(taskId), "status": .string(status)])
    }

    // MARK: Settings

    /// A call the settings window makes and decodes itself: extensions, devices, usage, preferences.
    func request<T: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue] = [:]) async throws -> T {
        try await connection.request(method, params)
    }

    // MARK: Subagents

    /// Everything under a conversation: what each was asked, what it last answered, its worktree.
    func subagents(of conversationId: String) async -> [TaskNode]? {
        try? await connection.request("delegate.tree", ["conversationId": .string(conversationId)])
    }

    func stopSubagents(of conversationId: String) {
        Task { try? await connection.send("delegate.stop", ["parentId": .string(conversationId)]) }
    }

    /// Merges a subagent's branch into the one it started from, only when that is clean.
    func mergeSubagent(_ childId: String) async throws -> MergeResult {
        try await connection.request("delegate.merge", ["childId": .string(childId)])
    }

    func cleanUpSubagent(_ childId: String) async throws {
        try await connection.send("delegate.cleanup", ["childId": .string(childId)])
    }

    func markRead(_ conversationId: String) {
        guard let conversation = conversations[conversationId], conversation.isUnread, isConnected else { return }
        setRead(conversationId, true)
    }

    func respond(to itemId: String, _ answer: JSONValue) async throws {
        try await connected()
        try await connection.send("request.respond", ["itemId": .string(itemId), "answer": answer])
    }

    func interrupt(_ conversationId: String) {
        Task {
            try? await connected()
            try? await connection.send("turn.interrupt", ["conversationId": .string(conversationId)])
        }
    }

    /// Takes a message off the queue before it runs.
    func removeQueued(_ turnId: String) async throws {
        let _: JSONValue? = try await connection.request("queue.remove", ["turnId": .string(turnId)])
    }

    /// The new title comes back as a change to the conversation.
    func regenerateTitle(_ id: String) {
        Task {
            do {
                try await connection.send("titles.regenerate", ["conversationId": .string(id)])
            } catch {
                onFailure?(String(localized: "没能重新生成标题：\(error.localizedDescription)").spacedName)
            }
        }
    }

    /// Calls off work the Host would do by itself, such as sending a turn on after a limit.
    func cancelTask(_ id: String) {
        Task { try? await connection.send("task.cancel", ["id": .string(id)]) }
    }

    /// Files waiting in a draft here, not sent yet, for the Host to keep.
    func holdAttachments(_ ids: [String]) {
        Task { try? await connection.send("attachments.hold", ["ids": .array(ids.prefix(100).map { .string($0) })]) }
    }

    func resumeQueue(_ conversationId: String) {
        Task { try? await connection.send("queue.resume", ["conversationId": .string(conversationId)]) }
    }
}

extension [HostModel] {
    /// Asks each of these machines at once and hands over each answer as it comes, so a machine
    /// that is slow or does not answer holds up none of the others. Returns once all have answered;
    /// cancelled, it cancels each question and returns at once.
    @MainActor
    func ask<Answer: Sendable>(_ question: @escaping @MainActor @Sendable (HostModel) async -> Answer, answered: (HostModel, Answer) -> Void) async {
        let (answers, done) = AsyncStream.makeStream(of: (HostModel, Answer).self)
        let asking = map { host in Task { @MainActor in done.yield((host, await question(host))) } }
        await withTaskCancellationHandler {
            for await (host, answer) in answers.prefix(count) { answered(host, answer) }
        } onCancel: {
            for task in asking { task.cancel() }
            done.finish()
        }
    }
}

/// A turn going back to before one rewinds: its message and when it was sent.
struct RewoundTurn: Decodable, Sendable {
    var id: String
    var text: String
    var createdAt: String
}

private struct RewoundTurns: Decodable, Sendable {
    var turns: [RewoundTurn]
}

private struct RestorePatch: Decodable, Sendable {
    var patch: String?
    var truncated: Bool?
}

private struct MoveResult: Decodable, Sendable {
    var failed: [String]
}

private struct KeptFile: Decodable {
    var attachment: AttachmentRef
}

/// A conversation's own notification setting (`Conversation.notifications`), as its menu offers it
/// on the Mac and the phone (2026-11-17): what the app does by default, only what needs you
/// (requests, failures, an agent's 提醒你), or nothing. Unread and badges stay as they are.
enum NotificationChoice: String, CaseIterable {
    case standard = "default"
    case needsYou = "needs_you"
    case off

    init(_ conversation: Conversation) {
        self = conversation.notifications.flatMap(Self.init(rawValue:)) ?? .standard
    }

    var title: String {
        switch self {
        case .standard: String(localized: "默认")
        case .needsYou: String(localized: "只在需要你处理时")
        case .off: String(localized: "关")
        }
    }
}
