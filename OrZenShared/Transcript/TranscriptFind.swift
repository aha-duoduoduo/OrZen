import OrZenKit
import SwiftUI

extension TranscriptRows {
    private static var batch: Int { 4 }

    func find(_ query: String?) {
        let query = query?.trimmingCharacters(in: .whitespaces)
        let next = query?.isEmpty == false ? query : nil
        if found.query == nil, next != nil, let host, let model { Task { await host.loadAllHistory(model.id) } }
        found = FoundWords(query: next)
        seeking = nil
        searched = false
        noteFound()
        if let next, let model, !rows.isEmpty {
            found.wait(for: ownTurnsOnly ? [] : model.records.outline.map(\.start).filter { !model.records.held.contains($0) })
            let top = topRowIndex(), section = section(ofRow: top) ?? FoundWords.whole
            let built = rows, above = Set(rows[..<top].map(\.id))
            seeking = { [weak self] found in
                guard let self else { return .none }
                let rows = self.rows
                let from = built[top...].lazy.compactMap { self.index(of: $0.id) }.first ?? rows.firstIndex { !above.contains($0.id) } ?? 0
                let down = found.first(from: from, in: rows, section: section)
                return down == .none ? found.next(from: nil, step: -1) : down
            }
            if !found.unread.isEmpty { search(next, in: model) } else { searched = true }
        }
        goOn()
        markFound(nil)
    }

    func moveMatch(_ step: Int) {
        guard let current = found.current else { return }
        if seeking != nil { return }
        seeking = { $0.next(from: current, step: step) }
        goOn()
    }

    func noteFound() {
        guard found.query != nil else { return }
        found.note(rows, sections: rowSections, held: model?.records.held ?? [], outline: model?.records.outline.map(\.start) ?? [])
        if found.current == nil, seeking == nil, found.unread.isEmpty { found.current = found.last }
    }

    func tellFound() { onMatches?(found.count, found.index) }

    func goOn() {
        defer { tellFound() }
        guard let step = seeking?(found) else { return }
        switch step {
        case .read: if searched { readOn() }
        case .none: seeking = nil
        case .at(let place):
            seeking = nil
            let before = found.current
            found.current = place
            if let index = index(of: place.row) { return show(found: index) }
            markFound(Set([before?.row].compactMap { $0 }))
            reveal(place.section) { [weak self] in
                guard let self, self.found.current == place, let index = self.index(of: place.row) else { return }
                self.show(found: index)
                self.tellFound()
            }
        }
    }

    private func search(_ query: String, in model: ConversationModel) {
        guard let host else { return }
        Task { [weak self] in
            var starts = await host.sections(holding: query, in: model)
            let translated = model.showingTranslation.filter { model.translations[$0]?.range(of: query, options: [.caseInsensitive, .widthInsensitive]) != nil }
            if !translated.isEmpty {
                if let extra = await host.sections(of: Array(translated), in: model) { starts? += extra } else { starts = nil }
            }
            guard let self, self.found.query == query, self.model === model else { return }
            if let starts { self.found.wait(for: Set(starts).filter { !model.records.held.contains($0) }) }
            self.searched = true
            self.goOn()
            self.readOn()
        }
    }

    private func readOn() {
        guard !readingFound, let query = found.query, let model, let host, !found.unread.isEmpty else { return }
        let here = found.current?.section ?? section(ofRow: topRowIndex()) ?? 0
        let after = found.unread.filter { $0 >= here }
        var order = after + found.unread.filter { $0 < here }.reversed()
        if case .read(let first) = seeking?(found) ?? .none {
            order = [first] + (order.filter { $0 > first } + order.filter { $0 < first })
        }
        let starts = Array(order.prefix(Self.batch))
        readingFound = true
        Task { [weak self] in
            let (contents, complete, gap) = await host.wholeSections(starts, of: model)
            if gap { host.refreshOutline(of: model) }
            let built = await self?.build(contents, of: model) ?? [:]
            guard let self else { return }
            self.readingFound = false
            guard self.model === model else { return }
            guard self.found.query == query else { return self.searched ? self.readOn() : () }
            for start in starts where !model.records.held.contains(start) && (complete || built[start] != nil) {
                self.found.read(start, (built[start] ?? []).compactMap { row in
                    let count = FoundWords.occurrences(of: query, in: row.content)
                    return count > 0 ? .init(id: row.id, count: count) : nil
                })
            }
            self.readingFound = !complete
            self.goOn()
            if self.found.current == nil, self.seeking == nil, self.found.unread.isEmpty { self.noteFound() }
            if !complete {
                try? await Task.sleep(for: .seconds(2))
                self.readingFound = false
                guard self.model === model else { return }
            }
            self.readOn()
        }
    }

    func build(_ contents: [SectionContent], of model: ConversationModel) async -> [Int: [TranscriptRow]] {
        guard !contents.isEmpty, self.model === model, var input = input(of: model.records, items: []) else { return [:] }
        let base = model.records
        return await Task.detached(priority: .userInitiated) {
            var alone = HeldRecords()
            alone.update(SectionOutline(epoch: base.epoch, seq: base.outlineSeq, keep: 0, sections: base.outline))
            var built: [Int: [TranscriptRow]] = [:]
            for content in contents {
                var records = alone
                records.take([content], epoch: base.epoch, seq: .max)
                input.records = records
                input.turns = records.turns
                input.items = records.shownItems
                let rows = TranscriptLayout.rows(input).rows
                built[content.start] = zip(rows, records.sections(of: rows)).compactMap { $1 == content.start ? $0 : nil }
            }
            return built
        }.value
    }

    func gallery(opening item: MediaItem) -> MediaGallery {
        var gallery = MediaGallery.of(rows, host: host?.id, scope: imageScope, webAllowed: remoteAllowed, opening: item)
        guard let model, let host, !ownTurnsOnly, host.offers("conversation.media"), model.records.held.count < model.records.outline.count else { return gallery }
        let scope = imageScope, web = remoteAllowed
        var shown: [Int: [MediaItem]] = [:], own: [TranscriptRow] = [], at = 0
        for (index, row) in rows.enumerated() {
            let start = section(ofRow: index) ?? at
            if start != at {
                shown[at, default: []] += MediaGallery.items(of: own, host: host.id, scope: scope, webAllowed: web)
                (own, at) = ([], start)
            }
            own.append(row)
        }
        shown[at, default: []] += MediaGallery.items(of: own, host: host.id, scope: scope, webAllowed: web)
        let here = shown.first { $0.value.contains { $0.id == item.id } }?.key ?? at, held = model.records.held
        var run = MediaRun(shown: shown, here: here, waiting: model.records.outline.map(\.start).filter { !held.contains($0) }, opening: item)
        let initial = run.items()
        guard let start = initial.firstIndex(where: { $0.id == item.id }) else { return gallery }
        (gallery.items, gallery.start) = (initial, start)
        gallery.more = { [weak self, run] found in
            Task { @MainActor in
                var run = run
                @MainActor func waitForRetry() async -> Bool {
                    try? await Task.sleep(for: .seconds(2))
                    guard self?.model === model, found(run.items(), true) else { return false }
                    while !host.isConnected {
                        try? await Task.sleep(for: .seconds(1))
                        guard self?.model === model, found(run.items(), true) else { return false }
                    }
                    return true
                }
                let openIds = Array(model.openedSteps.filter { !$0.contains(":") && !$0.contains("#") })
                var fetched: Set<Int> = []
                while true {
                    guard let self, self.model === model else { return }
                    if host.isConnected,
                       let media = await host.sections(showingMediaIn: model),
                       let open = await host.sections(of: openIds, in: model) {
                        run.waiting = Set(media + open).filter { !held.contains($0) }.sorted { abs($0 - here) < abs($1 - here) }
                        break
                    }
                    guard await waitForRetry() else { return }
                }
                guard found(run.items(), run.waiting.isEmpty) else { return }
                var missingAttempts: [Int: Int] = [:]
                while !run.waiting.isEmpty, let self, self.model === model {
                    let starts = Array(run.waiting.prefix(Self.batch))
                    let (contents, complete, gap) = await host.wholeSections(starts, of: model)
                    let built = await self.build(contents, of: model)
                    for (start, rows) in built { run.shown[start] = MediaGallery.items(of: rows, host: host.id, scope: scope, webAllowed: web) }
                    let done = Set(built.keys)
                    if complete {
                        fetched.formUnion(starts)
                        run.waiting.removeAll { starts.contains($0) }
                        for start in starts { missingAttempts[start] = nil }
                    } else {
                        fetched.formUnion(done)
                        run.waiting.removeAll { done.contains($0) }
                        for start in done { missingAttempts[start] = nil }
                        if gap {
                            host.refreshOutline(of: model)
                            for start in starts where !done.contains(start) {
                                let count = (missingAttempts[start] ?? 0) + 1
                                missingAttempts[start] = count
                                if count >= ConversationModel.maxSectionGaps { run.waiting.removeAll { $0 == start } }
                            }
                        }
                    }
                    guard found(run.items(), run.waiting.isEmpty) else { return }
                    if !complete, !run.waiting.isEmpty {
                        guard await waitForRetry() else { return }
                        if gap, host.isConnected,
                           let media = await host.sections(showingMediaIn: model),
                           let open = await host.sections(of: openIds, in: model) {
                            run.waiting = Set(media + open)
                                .filter { !held.contains($0) && !fetched.contains($0) && (missingAttempts[$0] ?? 0) < ConversationModel.maxSectionGaps }
                                .sorted { abs($0 - here) < abs($1 - here) }
                        }
                    }
                }
            }
        }
        return gallery
    }

    func quoted(_ words: String, then: @escaping (Int) -> Void) {
        func squeezed(_ text: String) -> String { text.filter { !$0.isWhitespace } }
        let unlisted = words.split(separator: "\n", omittingEmptySubsequences: false).map { $0.replacing(/^\s*(?:[-*+]|\d+[.)])\s+/, with: "") }
        let opening = String(squeezed(unlisted.joined(separator: "\n")).prefix(24))
        guard !opening.isEmpty, let model else { return }
        func quotes(_ row: TranscriptRow) -> Bool {
            if case .user = row.content { return false }
            return TranscriptLayout.searchText(row.content).map { squeezed(QuoteDraft.plain($0)).contains(opening) } ?? false
        }
        func here() { if let index = rows.firstIndex(where: quotes) { then(index) } }
        let line = unlisted.map { String(squeezed(String($0)).prefix(24)) }.first { !$0.isEmpty } ?? opening
        guard let host, !ownTurnsOnly, model.records.held.count < model.records.outline.count else { return here() }
        Task { [weak self] in
            for start in await host.sections(holding: line, in: model) ?? [] {
                guard let self, self.model === model else { return }
                if model.records.held.contains(start) {
                    guard let index = self.rows.indices.first(where: { self.rowSections[$0] == start && quotes(self.rows[$0]) }) else { continue }
                    return then(index)
                }
                let contents = await host.wholeSections([start], of: model).found
                guard let row = await self.build(contents, of: model)[start]?.first(where: quotes) else { continue }
                return self.reveal(start) { [weak self] in self?.index(of: row.id).map(then) }
            }
            here()
        }
    }
}
