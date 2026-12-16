import OrZenKit
import SwiftUI

/// Searching the transcript, the same on the Mac and the phone: every place the words occur in the
/// whole conversation, kept up to date as rows change. Sections that are not here and may hold the
/// words, by the Host's own search, are read and their rows built as if they were, those nearest to
/// what is shown first, and let go again; the one a match is in comes when it is gone to.
extension TranscriptRows {
    /// How many sections are read at once.
    private static var batch: Int { 4 }

    /// `nil` when the find bar closes: the marks go, the place stays.
    func find(_ query: String?) {
        let query = query?.trimmingCharacters(in: .whitespaces)
        let next = query?.isEmpty == false ? query : nil
        // From a Host that does not cut conversations, the whole is fetched to be searched.
        if found.query == nil, next != nil, let host, let model { Task { await host.loadAllHistory(model.id) } }
        found = FoundWords(query: next)
        seeking = nil
        searched = false
        noteFound()
        if let next, let model, !rows.isEmpty {
            found.wait(for: ownTurnsOnly ? [] : model.records.outline.map(\.start).filter { !model.records.held.contains($0) })
            // From where you are reading: the first match from the top of the screen down, else the last.
            let top = topRowIndex(), section = section(ofRow: top) ?? FoundWords.whole
            let built = rows, above = Set(rows[..<top].map(\.id))
            seeking = { [weak self] found in
                guard let self else { return .none }
                // The rows may have changed since: the same place among them.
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

    /// The next match, or the one before (`step` -1), round from the end to the start.
    func moveMatch(_ step: Int) {
        guard let current = found.current else { return }
        // A step still waiting for what is read goes before this one.
        if seeking != nil { return }
        seeking = { $0.next(from: current, step: step) }
        goOn()
    }

    /// A build came: where the words occur in its rows. The rows to mark again, when the match
    /// shown left one for another.
    func noteFound() {
        guard found.query != nil else { return }
        found.note(rows, sections: rowSections, held: model?.records.held ?? [], outline: model?.records.outline.map(\.start) ?? [])
        if found.current == nil, seeking == nil, found.unread.isEmpty { found.current = found.last }
    }

    func tellFound() { onMatches?(found.count, found.index) }

    /// Goes where the search is headed, once what lies on the way is known.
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
            // An answer shown translated is searched as it shows.
            let translated = model.showingTranslation.filter { model.translations[$0]?.range(of: query, options: [.caseInsensitive, .widthInsensitive]) != nil }
            if !translated.isEmpty {
                if let extra = await host.sections(of: Array(translated), in: model) { starts? += extra } else { starts = nil }
            }
            guard let self, self.found.query == query, self.model === model else { return }
            // Not reached: what this device has of them is searched.
            if let starts { self.found.wait(for: Set(starts).filter { !model.records.held.contains($0) }) }
            self.searched = true
            self.goOn()
            self.readOn()
        }
    }

    /// Reads sections that may hold the words, the one the search is headed for first, then those
    /// after what is shown, then those before it.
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
            // Not reached: those are read in a while, not told as having none.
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

    /// The rows of sections that are not here, each as it has them once it is.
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

    // MARK: Pictures

    /// What the viewer goes through: all the conversation shows, what is here at once and what is in
    /// the other sections as they are read, those nearest to it first.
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
        let initial = shown
        gallery.more = { [weak self] found in
            Task { @MainActor in
                var shown = initial
                func currentAll() -> [MediaItem] {
                    var seen = Set<String>()
                    return shown.keys.sorted().flatMap { shown[$0]! }.filter { seen.insert($0.id).inserted }
                }
                @MainActor func waitForRetry() async -> Bool {
                    try? await Task.sleep(for: .seconds(2))
                    guard self?.model === model, found(currentAll()) else { return false }
                    while !host.isConnected {
                        try? await Task.sleep(for: .seconds(1))
                        guard self?.model === model, found(currentAll()) else { return false }
                    }
                    return true
                }
                // Those named by what they say, and those with a step open, whose pictures only it tells.
                let openIds = Array(model.openedSteps.filter { !$0.contains(":") && !$0.contains("#") })
                var waiting: [Int]
                var fetched: Set<Int> = []
                while true {
                    guard let self, self.model === model else { return }
                    if host.isConnected,
                       let media = await host.sections(showingMediaIn: model),
                       let open = await host.sections(of: openIds, in: model) {
                        waiting = Set(media + open).filter { !held.contains($0) }.sorted { abs($0 - here) < abs($1 - here) }
                        break
                    }
                    guard await waitForRetry() else { return }
                }
                var missingAttempts: [Int: Int] = [:]
                while !waiting.isEmpty, let self, self.model === model {
                    let starts = Array(waiting.prefix(Self.batch))
                    let (contents, complete, gap) = await host.wholeSections(starts, of: model)
                    let built = await self.build(contents, of: model)
                    for (start, rows) in built { shown[start] = MediaGallery.items(of: rows, host: host.id, scope: scope, webAllowed: web) }
                    let done = Set(built.keys)
                    if complete {
                        fetched.formUnion(starts)
                        waiting.removeAll { starts.contains($0) }
                        for start in starts { missingAttempts[start] = nil }
                    } else {
                        fetched.formUnion(done)
                        waiting.removeAll { done.contains($0) }
                        for start in done { missingAttempts[start] = nil }
                        if gap {
                            host.refreshOutline(of: model)
                            for start in starts where !done.contains(start) {
                                let count = (missingAttempts[start] ?? 0) + 1
                                missingAttempts[start] = count
                                if count >= ConversationModel.maxSectionGaps { waiting.removeAll { $0 == start } }
                            }
                        }
                    }
                    guard found(currentAll()) else { return }
                    if !complete, !waiting.isEmpty {
                        guard await waitForRetry() else { return }
                        if gap, host.isConnected,
                           let media = await host.sections(showingMediaIn: model),
                           let open = await host.sections(of: openIds, in: model) {
                            waiting = Set(media + open)
                                .filter { !held.contains($0) && !fetched.contains($0) && (missingAttempts[$0] ?? 0) < ConversationModel.maxSectionGaps }
                                .sorted { abs($0 - here) < abs($1 - here) }
                        }
                    }
                }
            }
        }
        return gallery
    }

    // MARK: Quotes

    /// The row a quote in your message quotes: the first, from the top, whose words hold its
    /// opening; nothing when there is none. A section that is not here and holds it comes first.
    func quoted(_ words: String, then: @escaping (Int) -> Void) {
        func squeezed(_ text: String) -> String { text.filter { !$0.isWhitespace } }
        // A list quoted as Markdown writes it, the row's drawn with bullets: both without them.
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
