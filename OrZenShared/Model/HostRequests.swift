import Foundation
import OrZenKit

extension HostModel {

    /// `queue` waits for the running turn to end; otherwise the message joins it when the agent can take one.
    func send(text: String, attachments: [String] = [], to conversationId: String, queue: Bool = false) async throws {
        try await connected()
        let _: SendResult = try await connection.request("message.send", [
            "requestId": .string(UUID().uuidString), "conversationId": .string(conversationId), "text": .string(text),
            "delivery": queue ? "queue" : "auto",
            "attachmentIds": .array(attachments.map { .string($0) })
        ])
    }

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

    func kept(_ path: String, in conversationId: String) async throws -> AttachmentRef {
        try await connected()
        guard offers("files.keep") else { throw CocoaError(.featureUnsupported) }
        let result: KeptFile = try await connection.request("files.keep", ["path": .string(path), "conversationId": .string(conversationId)])
        return result.attachment
    }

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

    func updated(_ conversationId: String, _ patch: [String: JSONValue]) async throws {
        var params = patch
        params["id"] = .string(conversationId)
        try await connection.send("conversation.update", params)
    }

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

    func setNotifications(_ conversationId: String, _ choice: NotificationChoice) {
        update(conversationId, ["notifications": .string(choice.rawValue)])
    }

    func setRead(_ conversationId: String, _ read: Bool) {
        update(conversationId, ["read": .bool(read)])
    }

    func changeModel(_ conversation: Conversation, agent: String, model: String?) async throws {
        var patch: [String: JSONValue] = ["model": model.map { .string($0) } ?? .null]
        // A switch the host has made may not have come back yet: the model is only for this agent.
        patch[agent == conversation.agent ? "forAgent" : "agent"] = .string(agent)
        try await updated(conversation.id, patch)
    }

    func rename(_ conversationId: String, to title: String) {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, title != conversations[conversationId]?.title else { return }
        update(conversationId, ["title": .string(title)])
    }

    func delete(_ conversationId: String) async throws {
        try await connection.send("conversation.delete", ["id": .string(conversationId)])
    }

    func move(_ conversationId: String, to cwd: String) async throws -> [String] {
        let result: MoveResult = try await connection.request("conversation.move", ["id": .string(conversationId), "cwd": .string(cwd)])
        return result.failed
    }

    func transfer(_ conversationId: String, to machine: String, cwd: String, agent: String? = nil) async throws {
        var params: [String: JSONValue] = ["conversationId": .string(conversationId), "machine": .string(machine), "cwd": .string(cwd)]
        if let agent { params["agent"] = .string(agent) }
        try await connection.send("moves.transfer", params, timeout: .seconds(30 * 60))
    }

    func substitutes(for agent: String) -> [AgentInfo]? {
        guard !agents.isEmpty else { return nil }
        let usable = agents.filter(\.available)
        return usable.contains { $0.id == agent } ? nil : usable
    }

    func projectsToMoveTo(from cwd: String) -> [String] {
        var seen: Set<String> = [cwd]
        return conversations.values.filter { $0.isProject && $0.parentId == nil && $0.archivedAt == nil }
            .sorted { $0.activityAt > $1.activityAt }
            .compactMap { seen.insert($0.projectPath).inserted ? $0.projectPath : nil }
            .prefix(12)
            .sorted { placeName($0).localizedStandardCompare(placeName($1)) == .orderedAscending }
    }

    func deleteProject(_ cwd: String) async throws {
        try await connection.send("project.delete", ["cwd": .string(cwd)])
        renameProject(cwd, to: "")
    }

    func rewind(_ conversationId: String, turnId: String, text: String?, attachments: [String]) async throws {
        var params: [String: JSONValue] = ["id": .string(conversationId), "turnId": .string(turnId)]
        if let text {
            params["text"] = .string(text)
            params["attachmentIds"] = .array(attachments.map { .string($0) })
        }
        try await connected()
        try await connection.send("conversation.rewind", params)
    }

    func fork(_ conversationId: String, through turnId: String) async throws -> Conversation {
        let conversation: Conversation = try await connection.request("conversation.fork", [
            "id": .string(conversationId), "throughTurnId": .string(turnId)
        ])
        keep(conversation)
        return conversation
    }

    func recentCommands(agent: String) async -> [String: Double] {
        struct Recent: Decodable { var used: [String: Double] }
        guard offers("commands.recent") else { return [:] }
        let params: [String: JSONValue] = ["agent": .string(agent)]
        let result: Recent? = try? await connection.request("commands.recent", params)
        return result?.used ?? [:]
    }

    func translate(_ text: String, conversationId: String?) async throws -> String {
        struct Translated: Decodable { var text: String }
        var params: [String: JSONValue] = ["text": .string(text)]
        if let conversationId { params["conversationId"] = .string(conversationId) }
        let result: Translated = try await connection.request("translate.text", params)
        return result.text
    }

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
    /// Its own work in the background is left out: starting over ends it first.
    func restorePreview(_ conversationId: String, turnId: String) async throws -> RestoreResult {
        guard offers("checkpoints.restore") else { return RestoreResult(files: []) }
        do {
            var result: RestoreResult = try await connection.request("checkpoints.restore", [
                "conversationId": .string(conversationId), "turnId": .string(turnId)
            ])
            result.background?.removeAll { $0.id == conversationId }
            return result
        } catch let error as HostErrorBody where ["not_found", "unsupported"].contains(error.code) {
            return RestoreResult(files: [])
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

    func rewoundTurns(_ conversationId: String, from turnId: String) async -> [RewoundTurn]? {
        guard offers("conversation.rewindPreview") else { return nil }
        let result: RewoundTurns? = try? await connection.request("conversation.rewindPreview", [
            "id": .string(conversationId), "turnId": .string(turnId)
        ])
        return result?.turns
    }

    /// Goes back to before the turn and puts back the files of `restoring`, those the person was
    /// shown, beside the work in the background they were told of, in one request, so neither happens without the other; a Host without that does the
    /// two one after the other.
    func startOver(_ conversationId: String, turnId: String, restoring preview: RestoreResult?, text: String?, attachments: [String]) async throws {
        guard let preview, !preview.files.isEmpty else { return try await rewind(conversationId, turnId: turnId, text: text, attachments: attachments) }
        let files: JSONValue = .array(preview.files.map { .string($0.path) })
        let background: JSONValue = .array((preview.background ?? []).map { .string($0.id) })
        guard offers("checkpoints.startOver") else {
            let _: RestoreResult = try await connection.request("checkpoints.restore", [
                "conversationId": .string(conversationId), "turnId": .string(turnId), "confirm": true, "paths": files, "background": background
            ])
            return try await rewind(conversationId, turnId: turnId, text: text, attachments: attachments)
        }
        var params: [String: JSONValue] = ["conversationId": .string(conversationId), "turnId": .string(turnId), "paths": files, "background": background]
        if let text {
            params["text"] = .string(text)
            params["attachmentIds"] = .array(attachments.map { .string($0) })
        }
        try await connected()
        try await connection.send("checkpoints.startOver", params)
    }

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

    func request<T: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue] = [:]) async throws -> T {
        try await connection.request(method, params)
    }

    func subagents(of conversationId: String) async -> [TaskNode]? {
        try? await connection.request("delegate.tree", ["conversationId": .string(conversationId)])
    }

    func stopSubagents(of conversationId: String) {
        Task { try? await connection.send("delegate.stop", ["parentId": .string(conversationId)]) }
    }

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

    func removeQueued(_ turnId: String) async throws {
        let _: JSONValue? = try await connection.request("queue.remove", ["turnId": .string(turnId)])
    }

    func regenerateTitle(_ id: String) {
        Task {
            do {
                try await connection.send("titles.regenerate", ["conversationId": .string(id)])
            } catch {
                onFailure?(String(localized: "没能重新生成标题：\(error.localizedDescription)").spacedName)
            }
        }
    }

    func cancelTask(_ id: String) {
        Task { try? await connection.send("task.cancel", ["id": .string(id)]) }
    }

    func holdAttachments(_ ids: [String]) {
        Task { try? await connection.send("attachments.hold", ["ids": .array(ids.prefix(100).map { .string($0) })]) }
    }

    func resumeQueue(_ conversationId: String) {
        Task { try? await connection.send("queue.resume", ["conversationId": .string(conversationId)]) }
    }
}

extension [HostModel] {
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
