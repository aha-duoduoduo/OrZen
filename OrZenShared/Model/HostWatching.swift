import Foundation
import OrZenKit

extension HostModel {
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
            guard let result: WatchResult = try? await connection.request("conversation.open", ["id": .string(id), "limit": 80, "known": model.known]),
                  model.items.isEmpty, opened[id] === model else { return }
            model.replace(with: result)
            keep(result.conversation)
            fetchTruncated(in: model, result.items + (result.sections ?? []).flatMap(\.items))
            saveCopy(model)
        }
    }

    func show(_ id: String?) {
        guard id != watching else { return }
        if let previous = watching, previous != watchingBeside, !watchingPages.contains(previous), isConnected {
            Task { try? await connection.send("conversation.unwatch", ["id": .string(previous)]) }
        }
        let previous = watching
        watching = id
        left(previous)
        if let id { if isConnected { Task { await watch(id) } } else { open(id).awaitNews() } }
    }

    func showBeside(_ id: String?) {
        guard id != watchingBeside else { return }
        if let previous = watchingBeside, previous != watching, !watchingPages.contains(previous), isConnected {
            Task { try? await connection.send("conversation.unwatch", ["id": .string(previous)]) }
        }
        let previous = watchingBeside
        watchingBeside = id
        left(previous)
        if let id, id != watching, isConnected { Task { await watchBeside(id) } }
    }

    func showPages(_ ids: Set<String>) {
        guard ids != watchingPages else { return }
        let gone = watchingPages.subtracting(ids), added = ids.subtracting(watchingPages)
        watchingPages = ids
        for id in gone { left(id) }
        guard isConnected else { return }
        for id in gone where id != watching && id != watchingBeside {
            Task { try? await connection.send("conversation.unwatch", ["id": .string(id)]) }
        }
        for id in added where id != watching && id != watchingBeside { Task { await watchPage(id) } }
    }

    func watchPage(_ id: String) async {
        _ = await follow(id) { $0.watchingPages.contains(id) }
    }

    /// Stops watching `id` beside the one on screen, unless another card has taken its place.
    func stopShowingBeside(_ id: String) {
        if watchingBeside == id { showBeside(nil) }
    }

    func watchBeside(_ id: String) async {
        _ = await follow(id) { $0.watchingBeside == id }
    }

    func watch(_ id: String) async {
        if await follow(id, while: { $0.watching == id }) { await loadAllHistory(id) }
    }

    /// Asks again until it has come, as long as it is on screen and the connection stands: a new
    /// connection asks by itself (`catchUp`).
    private func follow(_ id: String, while still: (HostModel) -> Bool) async -> Bool {
        let connection = connections
        var pause = 3.0
        while true {
            do { return try await subscribe(id, while: still) } catch {
                Perf.log.error("watch failed: \(error.localizedDescription, privacy: .public)")
            }
            guard still(self) else { return false }
            opened[id]?.newsFailed()
            guard isConnected, connection == connections else { return false }
            try? await Task.sleep(for: .seconds(pause))
            guard still(self), isConnected, connection == connections else { return false }
            pause = min(pause * 2, 30)
        }
    }

    var onScreen: Set<String> { watchingPages.union([watching, watchingBeside].compactMap { $0 }) }

    private func left(_ id: String?) {
        if let id, !onScreen.contains(id) { opened[id]?.stopAwaiting() }
    }

    func awaiting(_ id: String) -> Bool { opened[id]?.awaiting ?? false }

    private func subscribe(_ id: String, while still: (HostModel) -> Bool) async throws -> Bool {
        let model = open(id)
        let started = ContinuousClock.now
        let result: WatchResult
        model.willCatchUp()
        do {
            result = try await connection.request("conversation.watch", ["id": .string(id), "since": .number(Double(model.seq)), "limit": 80, "known": model.known])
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
        var fresh: [SectionContent] = []
        if let outline = result.outline, result.mode == "window" {
            let given = Set((result.sections ?? []).map(\.start))
            let outdated = model.records.outdated(by: outline, since: model.seq).filter { !given.contains($0) }
            if !outdated.isEmpty, outdated.count <= 24, let sections = await sections(outdated, of: id), sections.epoch == outline.epoch { fresh = sections.sections }
            guard still(self) else { return false }
        }
        model.replace(with: result, fresh: fresh)
        keep(result.conversation)
        fetchTruncated(in: model, result.items + ((result.sections ?? []) + fresh).flatMap { $0.items + $0.around })
        fetchOpened(in: model, Array(model.items.values))
        refreshOutline(of: model)
        saveCopy(model)
        return true
    }

    func wholeSections(_ starts: [Int], of model: ConversationModel) async -> (found: [SectionContent], complete: Bool, gap: Bool) {
        var (found, _, complete, gap) = await readSections(starts, of: model)
        var missing: Set<Int> = []
        for (at, section) in found.enumerated() {
            for (index, item) in section.items.enumerated() where Self.isCut(item) {
                if let full: ItemResult = try? await connection.request("item.get", ["id": .string(item.id)]) { found[at].items[index].data = full.item.data } else { missing.insert(section.start) }
            }
        }
        return (found.filter { !missing.contains($0.start) }, complete && missing.isEmpty, gap)
    }

    private static func isCut(_ item: Item) -> Bool {
        (item.truncated ?? []).contains("text") && (item.kind == "assistant" || item.kind == "user") && item.status != "running"
    }

    func sections(of items: [String], in model: ConversationModel) async -> [Int]? {
        var starts: [Int] = []
        for id in items where model.items[id] == nil {
            do {
                let place: PlaceResult = try await connection.request("conversation.place", ["id": .string(model.id), "itemId": .string(id)])
                if let start = place.start { starts.append(start) }
            } catch let error as HostErrorBody where error.code == "not_found" {
                continue
            } catch {
                return nil
            }
        }
        return starts
    }

    private func sections(_ starts: [Int], of id: String) async -> SectionsResult? {
        try? await connection.request("conversation.sections", ["id": .string(id), "starts": .array(starts.map { .number(Double($0)) })])
    }

    func readSections(_ starts: [Int], of model: ConversationModel) async -> (found: [SectionContent], seq: Int, complete: Bool, gap: Bool) {
        let started = ContinuousClock.now
        let id = model.id, epoch = model.records.epoch, store = store.sections
        let unique = Set(starts)
        let wanted = starts.compactMap { start in
            model.records.index(at: start).map { model.records.outline[$0] }.flatMap { $0.start == start ? (start, $0.seq) : nil }
        }
        let upToDate = !model.records.isStale
        var seq = model.records.outlineSeq
        var found = !upToDate ? [] : await Task.detached(priority: .userInitiated) { wanted.compactMap { store.load(id, start: $0.0, seq: $0.1) } }.value
        if found.isEmpty { seq = .max }
        let here = Set(found.map(\.start))
        let missing = wanted.map(\.0).filter { !here.contains($0) }
        var complete = Set(wanted.map(\.0)).count == unique.count
        var gap = !complete
        if !missing.isEmpty {
            if isConnected, let result = await sections(missing, of: id) {
                if result.epoch == epoch, model.records.epoch == epoch {
                    found += result.sections
                    seq = min(seq, result.seq)
                    store.save(result.sections, of: id)
                    let received = Set(result.sections.map(\.start))
                    if missing.contains(where: { !received.contains($0) }) {
                        complete = false
                        gap = true
                    }
                } else {
                    complete = false
                    gap = true
                    if result.epoch != model.records.epoch { model.take([], epoch: result.epoch, seq: result.seq) }
                }
            } else {
                complete = false
            }
        }
        if gap, model.records.epoch == epoch { model.markOutlineStale() }
        #if ORZEN_TEST_HOOKS
        ScaleProbe.read(starts, of: id)
        #endif
        Perf.log.info("sections read=\(here.count) fetched=\(missing.count) ms=\(Perf.milliseconds(since: started), format: .fixed(precision: 0))")
        return (model.records.epoch == epoch ? found : [], seq, complete, gap)
    }

    func fetchSections(_ starts: [Int], of model: ConversationModel, then: @escaping @MainActor () -> Void) {
        let ask = starts.filter { model.canFetchSection($0) }
        guard !model.fetchingSections, !ask.isEmpty else { return }
        let beforeEpoch = model.records.epoch
        model.fetchingSections = true
        Task {
            let (found, seq, complete, gap) = await readSections(ask, of: model)
            model.fetchingSections = false
            let received = Set(found.map(\.start))
            for start in received { model.sectionGaps[start] = nil }
            if !found.isEmpty {
                model.take(found, epoch: model.records.epoch, seq: seq)
                fetchTruncated(in: model, found.flatMap { $0.items + $0.around })
                fetchOpened(in: model, found.flatMap(\.items))
            }
            var retryAfterRefresh = true
            if gap, model.records.epoch == beforeEpoch {
                for start in ask where !received.contains(start) { model.sectionGaps[start, default: 0] += 1 }
                retryAfterRefresh = ask.contains { !received.contains($0) && (model.sectionGaps[$0] ?? 0) < ConversationModel.maxSectionGaps }
            }
            if !gap || retryAfterRefresh { refreshOutline(of: model) }
            // Not reached: asked again as the text moves, or once connected; missing sections wait
            // for the outline to refresh unless it already moved to a new epoch while reading.
            if complete || (gap && model.records.epoch != beforeEpoch && !model.records.isStale) { then() }
        }
    }

    func sections(holding words: String, in model: ConversationModel) async -> [Int]? {
        let found: FindResult? = try? await connection.request("conversation.find", ["id": .string(model.id), "text": .string(words)])
        return found?.starts
    }

    func sections(showingMediaIn model: ConversationModel) async -> [Int]? {
        do {
            let found: FindResult = try await connection.request("conversation.media", ["id": .string(model.id)])
            return found.starts
        } catch let error as HostErrorBody where error.code == "not_found" {
            return []
        } catch {
            return nil
        }
    }

    func refreshOutline(of model: ConversationModel) {
        guard offers("conversation.outline"), isConnected, !model.readOnly, !model.fetchingOutline,
              !model.records.isSectioned || model.records.isStale || model.records.tailCount > 200 else { return }
        model.fetchingOutline = true
        Task {
            defer { model.fetchingOutline = false }
            if model.records.isSectioned { try? await Task.sleep(for: .seconds(1)) }
            guard opened[model.id] === model,
                  let outline: SectionOutline = try? await connection.request("conversation.outline", ["id": .string(model.id), "known": model.known]) else { return }
            if model.records.begins(outline) {
                model.fetchingOutline = false
                return model.cut(outline)
            }
            guard let result: WatchResult = try? await connection.request("conversation.open", ["id": .string(model.id), "limit": 80, "known": model.known]),
                  opened[model.id] === model, !model.records.isSectioned, result.conversation.deletedAt == nil else { return }
            model.replace(with: result)
            fetchTruncated(in: model, (result.sections ?? []).flatMap { $0.items + $0.around })
            saveCopy(model)
        }
    }

    func fetchAgents(of model: ConversationModel) {
        guard offers("conversation.subagents"), isConnected, !model.readOnly, !model.agentsListed, model.records.outline.contains(where: { ($0.agents ?? 0) > 0 }),
              fetching.insert("agents|\(model.id)").inserted else { return }
        Task {
            defer { fetching.remove("agents|\(model.id)") }
            guard let result: SubagentsResult = try? await connection.request("conversation.subagents", ["id": .string(model.id)]) else { return }
            model.take(agents: result.agents)
        }
    }

    func promptsSent(in model: ConversationModel, beyond reached: Int) -> [String] {
        let records = model.records
        let from = records.layout.spaces.last.map(\.end) ?? .min
        var sent = model.items.values.filter { $0.kind == "user" && $0.position >= from && !$0.text.isEmpty }.sorted { $0.position > $1.position }.map(\.text)
        let older = model.sentBefore.filter { $0.position < from }
        sent += older.map(\.text)
        if from > .min, reached + 20 > sent.count, offers("conversation.prompts"), isConnected, fetching.insert("sent|\(model.id)").inserted {
            let before = older.last?.position ?? from
            Task {
                defer { fetching.remove("sent|\(model.id)") }
                guard let result: PromptsResult = try? await connection.request("conversation.prompts", [
                    "id": .string(model.id), "before": .number(Double(before)), "limit": 100]) else { return }
                model.sentBefore = older + result.prompts
            }
        }
        return sent
    }

    /// Where the first turn is that ended after the last read (`ConversationModel.unread`).
    func firstUnread(in model: ConversationModel) async -> PlaceResult? {
        guard let unread = model.unread else { return nil }
        let format = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        return try? await connection.request("conversation.place", ["id": .string(model.id),
            "after": .string(unread.after?.formatted(format) ?? ""), "until": .string(unread.until.formatted(format))])
    }

    func fetchInner(of itemId: String, in model: ConversationModel) {
        guard !model.records.holdsInner(of: itemId), fetching.insert("inner|\(itemId)").inserted else { return }
        Task {
            defer { fetching.remove("inner|\(itemId)") }
            guard let result: InnerResult = try? await connection.request("conversation.inner", ["itemId": .string(itemId)]) else { return }
            model.take(inner: result.items, of: itemId)
            fetchTruncated(in: model, result.items)
        }
    }

    private func fetchOpened(in model: ConversationModel, _ items: [Item]) {
        for item in items where item.inner == true && model.openedSteps.contains(item.id) { fetchInner(of: item.id, in: model) }
    }

    func pin(_ stepId: String, in model: ConversationModel) {
        guard let item = model.items[stepId] ?? model.agents[stepId] else { return }
        model.pin(item, inner: [])
        guard offers("conversation.inner") else { return }
        Task {
            guard let result: InnerResult = try? await connection.request("conversation.inner", ["itemId": .string(stepId)]) else { return }
            model.pin(item, inner: result.items)
            fetchTruncated(in: model, result.items)
        }
    }

    func saveLocalCopy(_ model: ConversationModel) {
        guard !model.items.isEmpty else { return }
        saveCopy(model)
    }

    func loadHistory(_ id: String) {
        guard !offers("conversation.sections"), let model = opened[id], model.hasMoreBefore, !model.loadingHistory, let first = model.firstPosition else { return }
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
    /// Only from a Host that does not cut conversations: one that does is asked for what is near the
    /// screen (`TranscriptSections`).
    func loadAllHistory(_ id: String) async {
        guard !offers("conversation.sections"), let model = opened[id] else { return }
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

    func fetchFull(_ itemId: String, in model: ConversationModel) {
        guard let item = model.items[itemId], !(item.truncated ?? []).isEmpty, fetching.insert(itemId).inserted else { return }
        Task {
            defer { fetching.remove(itemId) }
            guard let full: ItemResult = try? await connection.request("item.get", ["id": .string(itemId)]) else { return }
            model.replaceItem(full.item)
        }
    }

    func fetchTruncated(in model: ConversationModel, _ items: [Item]) {
        for item in items where Self.isCut(item) {
            guard fetching.insert(item.id).inserted else { continue }
            Task {
                defer { fetching.remove(item.id) }
                guard let full: ItemResult = try? await connection.request("item.get", ["id": .string(item.id)]) else { return }
                model.replaceItem(full.item)
            }
        }
    }
}
