import Foundation
import OrZenKit

/// Opening a machine's conversations: from memory, then the local copy, then the Host; watching
/// the one on screen, the one on the front card and the iPad's other pages; and reading their
/// history.
extension HostModel {
    /// The conversation's model, from memory, then the local copy, then the Host.
    func open(_ id: String) -> ConversationModel {
        if let model = opened[id] {
            touch(id)
            return model
        }
        let model = ConversationModel(id: id)
        if let snapshot = store.loadConversation(id) { model.restore(snapshot) }
        opened[id] = model
        touch(id)
        return model
    }

    /// Reads the local copies of these conversations off the main thread, so opening one later
    /// does not wait for the disk and the decoder.
    func preload(_ ids: [String]) {
        let wanted = ids.filter { opened[$0] == nil }
        guard !wanted.isEmpty else { return }
        let store = self.store
        Task {
            let snapshots = await Task.detached(priority: .utility) {
                wanted.compactMap { id in store.loadConversation(id).map { (id, $0) } }
            }.value
            for (id, snapshot) in snapshots where opened[id] == nil {
                let model = ConversationModel(id: id)
                model.restore(snapshot)
                opened[id] = model
                touch(id)
            }
        }
    }

    private func touch(_ id: String) {
        recent.removeAll { $0 == id }
        recent.append(id)
        while recent.count > 12, let oldest = recent.first(where: { $0 != watching && $0 != watchingBeside && !watchingPages.contains($0) }) {
            recent.removeAll { $0 == oldest }
            opened[oldest] = nil
        }
    }

    /// Fetches a conversation that is not on this device yet while the pointer rests on it, so it
    /// opens with its text instead of empty. Watching it later asks only for what came after.
    func prefetch(_ id: String) {
        let model = open(id)
        guard model.items.isEmpty, model.seq == 0, isConnected, fetching.insert(id).inserted else { return }
        Task {
            defer { fetching.remove(id) }
            guard let result: WatchResult = try? await connection.request("conversation.open", ["id": .string(id), "limit": 80]),
                  model.items.isEmpty, opened[id] === model else { return }
            model.replace(with: result)
            keep(result.conversation)
            fetchTruncated(in: model, result.items)
            saveCopy(model)
        }
    }

    /// Watches one conversation: the one on screen.
    func show(_ id: String?) {
        guard id != watching else { return }
        if let previous = watching, previous != watchingBeside, !watchingPages.contains(previous), isConnected {
            Task { try? await connection.send("conversation.unwatch", ["id": .string(previous)]) }
        }
        watching = id
        if let id, isConnected { Task { await watch(id) } }
    }

    /// Watches the conversation on the front card, beside the one on screen.
    func showBeside(_ id: String?) {
        guard id != watchingBeside else { return }
        if let previous = watchingBeside, previous != watching, !watchingPages.contains(previous), isConnected {
            Task { try? await connection.send("conversation.unwatch", ["id": .string(previous)]) }
        }
        watchingBeside = id
        if let id, id != watching, isConnected { Task { await watchBeside(id) } }
    }

    /// Watches the conversations on the iPad's other pages too, beside the one being used: each
    /// comes in as it is written, as the one on screen does.
    func showPages(_ ids: Set<String>) {
        guard ids != watchingPages else { return }
        let gone = watchingPages.subtracting(ids), added = ids.subtracting(watchingPages)
        watchingPages = ids
        guard isConnected else { return }
        for id in gone where id != watching && id != watchingBeside {
            Task { try? await connection.send("conversation.unwatch", ["id": .string(id)]) }
        }
        for id in added where id != watching && id != watchingBeside { Task { await watchPage(id) } }
    }

    func watchPage(_ id: String) async {
        _ = try? await subscribe(id) { $0.watchingPages.contains(id) }
    }

    /// Stops watching `id` beside the one on screen, unless another card has taken its place.
    func stopShowingBeside(_ id: String) {
        if watchingBeside == id { showBeside(nil) }
    }

    func watchBeside(_ id: String) async {
        _ = try? await subscribe(id) { $0.watchingBeside == id }
    }

    func watch(_ id: String) async {
        do {
            guard try await subscribe(id, while: { $0.watching == id }) else { return }
            await loadAllHistory(id)
        } catch {
            Perf.log.error("watch failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Watches a conversation for the one on screen, the front card or an iPad page, and takes
    /// what the Host has after what is here, while `still` says it is still wanted there. False
    /// when it was not taken: no longer wanted, or gone from the Host.
    private func subscribe(_ id: String, while still: (HostModel) -> Bool) async throws -> Bool {
        let model = open(id)
        let started = ContinuousClock.now
        let result: WatchResult
        do {
            result = try await connection.request("conversation.watch", ["id": .string(id), "since": .number(Double(model.seq)), "limit": 80])
        } catch let error as HostErrorBody where error.code == "not_found" {
            if still(self) { gone(id) }
            return false
        }
        Perf.log.info("watch \(result.mode, privacy: .public) items=\(result.items.count) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 0))")
        guard still(self) else { return false }
        if result.conversation.deletedAt != nil {
            gone(id)
            return false
        }
        model.replace(with: result)
        keep(result.conversation)
        fetchTruncated(in: model, result.items)
        saveCopy(model)
        return true
    }

    /// Saves where the transcript was left, with the newest items.
    func saveLocalCopy(_ model: ConversationModel) {
        guard !model.items.isEmpty else { return }
        saveCopy(model)
    }

    func loadHistory(_ id: String) {
        guard let model = opened[id], model.hasMoreBefore, !model.loadingHistory, let first = model.firstPosition else { return }
        let window = model.windows
        model.historyLoad = Task {
            defer { model.historyLoad = nil }
            guard let result: HistoryResult = try? await connection.request("conversation.history", [
                "id": .string(id), "before": .number(Double(first)), "limit": 80
            ]), model.windows == window else { return }
            model.prepend(history: result)
            fetchTruncated(in: model, result.items)
        }
    }

    /// All of a conversation's history, in pages of 500 until the first item: right after the
    /// conversation on screen is watched, so the scroller measures all of it and scrolling up
    /// never waits; and for searching it. The pages go into the transcript together, so it is
    /// rebuilt once and the scroller changes once, unless the reader reaches the top first. A page
    /// already on its way goes in first, and the rest is read from where it ends; what was read for
    /// records taken whole since is dropped, and read again from the new ones.
    func loadAllHistory(_ id: String) async {
        guard let model = opened[id] else { return }
        // Each load lets go of `historyLoad` before it ends, so this never finds a finished one.
        while let running = model.historyLoad { await running.value }
        guard model.hasMoreBefore, model.firstPosition != nil else { return }
        let reading = Task { await readAllHistory(id, into: model) }
        model.historyLoad = Task {
            _ = await reading.value
            model.historyLoad = nil
        }
        if await reading.value, watching == id { await loadAllHistory(id) }
    }

    /// True when what it read was dropped, the records having been taken whole meanwhile.
    private func readAllHistory(_ id: String, into model: ConversationModel) async -> Bool {
        guard var first = model.firstPosition else { return false }
        let window = model.windows
        let started = ContinuousClock.now
        var pages = 0
        var arrived: [Item] = []
        var arrivedTurns: [Turn] = []
        var more = true
        // Stops when another conversation is shown; scrolling up there asks for the rest.
        while more, watching == id {
            guard let result: HistoryResult = try? await connection.request("conversation.history", [
                "id": .string(id), "before": .number(Double(first)), "limit": 500
            ]) else { break }
            guard model.windows == window else { return true }
            arrived += result.items
            arrivedTurns += result.turns
            more = result.hasMoreBefore && !result.items.isEmpty
            first = result.items.map(\.position).min() ?? first
            pages += 1
            if model.historyWanted {
                model.historyWanted = false
                model.prepend(arrived, turns: arrivedTurns, hasMoreBefore: more)
                fetchTruncated(in: model, arrived)
                arrived = []
                arrivedTurns = []
            }
        }
        if !arrived.isEmpty || !more {
            model.prepend(arrived, turns: arrivedTurns, hasMoreBefore: more)
            fetchTruncated(in: model, arrived)
        }
        Perf.log.info("history all pages=\(pages) items=\(model.items.count) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 0))")
        return false
    }

    /// An item whose fields arrived cut, in full: a step opened to read its output.
    func fetchFull(_ itemId: String, in model: ConversationModel) {
        guard let item = model.items[itemId], !(item.truncated ?? []).isEmpty, fetching.insert(itemId).inserted else { return }
        Task {
            defer { fetching.remove(itemId) }
            guard let full: ItemResult = try? await connection.request("item.get", ["id": .string(itemId)]) else { return }
            model.replaceItem(full.item)
        }
    }

    /// Replies and messages over 16 KB arrive cut, from the newest window, history or a change;
    /// the full text is fetched for reading, once while it is on its way.
    func fetchTruncated(in model: ConversationModel, _ items: [Item]) {
        for item in items where (item.truncated ?? []).contains("text") && (item.kind == "assistant" || item.kind == "user") && item.status != "running" {
            guard fetching.insert(item.id).inserted else { continue }
            Task {
                defer { fetching.remove(item.id) }
                guard let full: ItemResult = try? await connection.request("item.get", ["id": .string(item.id)]) else { return }
                model.replaceItem(full.item)
            }
        }
    }
}
