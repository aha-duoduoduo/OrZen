import Foundation
import Testing
@testable import OrZenKit

/// A conversation held in part shows, of what it holds, exactly the rows the whole conversation
/// has: one missing, out of place or counted wrongly would look like what the agent did. The
/// conversation and how it is cut come from the Host's tests (`Host/test/sections-fixture.test.ts`).
struct SectionsTests {
    struct Sample: Decodable {
        struct Cut: Decodable { var start: Int; var seq: Int; var items: [String]; var inner: [String]; var turns: [String]; var around: [[String]] }
        var items: [Item]
        var turns: [Turn]
        var outline: SectionOutline
        var sections: [Cut]
        struct Grown: Decodable { var items: Int; var outline: SectionOutline }
        var grown: [Grown]

        func content(_ index: Int) -> SectionContent {
            let cut = sections[index]
            func found(_ ids: [String]) -> [Item] {
                ids.map { id in
                    var item = byId[id]!
                    if cut.inner.contains(id) { item.inner = true }
                    return item
                }
            }
            return SectionContent(start: cut.start, seq: cut.seq, items: found(cut.items), turns: turns.filter { cut.turns.contains($0.id) }, around: cut.around.map { entry in
                var item = found([entry[0]])[0]
                item.of = entry.count > 1 ? entry[1] : nil
                return item
            })
        }
        var byId: [String: Item] { Self.index(items) }
        static func index(_ items: [Item]) -> [String: Item] { Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last }) }
    }

    static let sample: Sample = {
        let url = ProtocolFixtureTests.fixtures.appendingPathComponent("conversation.sections.sample.json")
        return try! JSONDecoder().decode(Sample.self, from: Data(contentsOf: url))
    }()
    static let contents = sample.sections.indices.map { sample.content($0) }

    struct Random: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            return state ^ (state >> 31)
        }
    }

    func builder(coordinator: Bool, toggled: Set<String>, opened: Set<String>) -> TranscriptBuilder {
        var builder = TranscriptBuilder(cwd: "/tmp", agentName: { $0 }, modelName: { model, _ in model }, toggled: toggled, openedSteps: opened,
                                        markdown: { MarkdownBlocks.parse($0.text) })
        builder.foldsExchanges = coordinator
        return builder
    }

    /// The rows of what is held, each stretch between blanks, against the same stretch of all rows.
    func compare(_ records: HeldRecords, all: [TranscriptRow], with builder: TranscriptBuilder, note: Comment) {
        let rows = builder.rows(items: records.shownItems, turns: records.turns, defaultAgent: "fake", layout: records.layout)
        #expect(Set(rows.map(\.id)).count == rows.count, note)
        let places = Dictionary(all.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
        var expected = 0
        var afterBlank = false
        for row in rows {
            if case .space = row.content { afterBlank = true; continue }
            guard let place = places[row.id] else { Issue.record("\(row.id) is not in the whole, \(note)"); return }
            if afterBlank { #expect(place >= expected, note) } else if place != expected {
                Issue.record("\(row.id) at \(place), not \(expected) \(all[expected].id), \(note)")
                return
            }
            var whole = all[place], part = row
            // The space above the first row after a blank, whose row before is not known.
            if afterBlank { whole.gap = .none; part.gap = .none }
            if whole != part { Issue.record("\(row.id) differs, \(note)\n\(whole)\n\(part)"); return }
            expected = place + 1
            afterBlank = false
        }
        if !afterBlank { #expect(expected == all.count, note) }
        // A row is in a section held: every row of those held is here.
        #expect(rows.contains { if case .space = $0.content { false } else { true } }, note)
    }

    /// Followed as it grows, sections let go and fetched meanwhile, at times read before changes that
    /// came first, it holds what the conversation has.
    @Test func whatComesMeanwhileIsNeitherLostNorMisplaced() throws {
        let sample = Self.sample, turns = Dictionary(uniqueKeysWithValues: sample.turns.map { ($0.id, $0) })
        let items = sample.items.sorted { $0.position < $1.position }
        for seed in 0..<12 {
            var random = Random(state: UInt64(seed))
            var records = HeldRecords()
            records.replace(items: [], turns: [])
            var sent = 0
            for step in sample.grown {
                /// A section's items and turns so far; those of the final cut whose end it has reached.
                func content(_ start: Int, through count: Int) -> SectionContent? {
                    guard let index = sample.sections.firstIndex(where: { $0.start == start }), let here = records.index(at: start),
                          records.end(of: here) == (index + 1 < sample.sections.count ? sample.sections[index + 1].start : .max) else { return nil }
                    var content = Self.contents[index]
                    let last = items[count - 1].position
                    content.items.removeAll { $0.position > last }
                    content.around.removeAll { $0.position > last }
                    return content
                }
                while sent < step.items {
                    let next = min(step.items, sent + Int.random(in: 1...40, using: &random))
                    // Asked for now, read before what comes next, here after it.
                    let asked = records.outline.map(\.start).filter { !records.held.contains($0) && Int.random(in: 0..<6, using: &random) == 0 }
                        .compactMap { sent > 0 ? content($0, through: sent) : nil }
                    let coming = Array(items[sent..<next])
                    records.merge(items: coming.filter { $0.parentId == nil }, turns: Set(coming.compactMap(\.turnId)).compactMap { turns[$0] })
                    records.take(asked, epoch: records.epoch, seq: .max)
                    sent = next
                }
                records.update(step.outline)
                records.drop(records.held.filter { _ in Int.random(in: 0..<3, using: &random) == 0 })
            }
            for start in records.held {
                let index = try #require(sample.sections.firstIndex { $0.start == start })
                let differ = Set(records.content(of: start)!.items.map(\.id)).symmetricDifference(sample.sections[index].items)
                #expect(differ.isEmpty, "seed \(seed), section \(start)")
            }
            var fresh = HeldRecords()
            fresh.install(sample.outline, Self.contents.filter { records.held.contains($0.start) }, since: 0)
            let differ = Set(records.shownItems.map(\.id)).symmetricDifference(fresh.shownItems.map(\.id)).compactMap { sample.byId[$0] }
            #expect(differ.isEmpty, "seed \(seed)")
            #expect(Set(records.turns.keys).symmetricDifference(fresh.turns.keys).isEmpty && records.layout == fresh.layout, "seed \(seed)")
        }
    }

    /// Back after time away: what changed meanwhile in a section held, what changed while the answer
    /// was on its way, and a message not yet sent are all there, each once.
    @Test func whatChangedWhileAwayIsTakenOnReturn() throws {
        let sample = Self.sample, turns = Dictionary(uniqueKeysWithValues: sample.turns.map { ($0.id, $0) })
        let items = sample.items.sorted { $0.position < $1.position }
        let end = sample.sections.count - 1
        for seed in 0..<20 {
            var random = Random(state: UInt64(seed))
            func reworded(_ item: Item, _ text: String, seq: Int) -> Item {
                var item = item
                item.seq = seq
                item.data = .object(["text": .string(text)])
                return item
            }
            var records = HeldRecords()
            records.replace(items: [], turns: [])
            let left = Int.random(in: 4..<sample.grown.count - 2, using: &random)
            var sent = 0
            for step in sample.grown[...left] {
                let coming = items[sent..<step.items]
                records.merge(items: coming.filter { $0.parentId == nil }, turns: Set(coming.compactMap(\.turnId)).compactMap { turns[$0] })
                records.update(step.outline)
                sent = step.items
            }
            let leftAt = sample.grown[left].outline.seq
            var sending = items[sent - 1]
            (sending.id, sending.turnId, sending.parentId, sending.kind) = ("sending", "sending", nil, "user")
            records.add(local: reworded(sending, "在路上", seq: 0))
            records.drop(records.held.filter { _ in Bool.random(using: &random) })

            // Away: the rest is written, and an item far up is reworded.
            let seq = sample.outline.seq
            let old = try #require(records.held.sorted().first.flatMap { start in sample.sections.firstIndex { $0.start == start } })
            let word = try #require(Self.contents[old].items.first { $0.kind == "assistant" })
            let changed = reworded(word, "离开时改的", seq: seq + 1)
            var outline = sample.outline, contents = Self.contents
            outline.seq = seq + 1
            outline.sections[old].seq = seq + 1
            contents[old].items = contents[old].items.map { $0.id == word.id ? changed : $0 }

            // The answer is on its way as the last words go on.
            let last = try #require(Self.contents[end].items.last { $0.kind == "assistant" })
            let live = reworded(last, "回来后改的", seq: seq + 2)
            records.merge(items: [live], turns: last.turnId.flatMap { turns[$0] }.map { [$0] } ?? [])
            records.install(outline, Array(contents[(end - 1)...]), since: leftAt)

            #expect(records.items[last.id]?.text == "回来后改的", "seed \(seed)")
            #expect(records.items["sending"] != nil && records.place["sending"] == sample.sections[end].start, "seed \(seed)")
            #expect(old >= end - 1 || !records.held.contains(sample.sections[old].start), "seed \(seed)")
            let outdated = records.outline.map(\.start).filter { !records.held.contains($0) }
            records.take(contents.filter { outdated.contains($0.start) }, epoch: outline.epoch, seq: .max)
            #expect(records.items[word.id]?.text == "离开时改的", "seed \(seed)")
            let whole = Set(sample.items.filter { $0.parentId == nil }.map(\.id))
            #expect(Set(records.items.values.filter { $0.parentId == nil }.map(\.id)) == whole.union(["sending"]), "seed \(seed)")
        }
    }

    /// Some newest items, from before the conversation was cut, are not taken for whole sections:
    /// what is missing of them would never be asked for.
    @Test func newestItemsAloneAreNoSection() throws {
        let sample = Self.sample
        let items = sample.items.filter { $0.parentId == nil }.sorted { $0.position < $1.position }
        let turns = Dictionary(uniqueKeysWithValues: sample.turns.map { ($0.id, $0) })
        for count in [60, 150, 400] {
            var records = HeldRecords()
            let newest = Array(items.suffix(count))
            records.replace(items: newest, turns: Set(newest.compactMap(\.turnId)).compactMap { turns[$0] })
            #expect(!records.begins(sample.outline))
            records.install(sample.outline, Self.contents.suffix(2), since: sample.outline.seq)
            #expect(records.held == Set(sample.sections.suffix(2).map(\.start)))
        }
        var all = HeldRecords()
        all.replace(items: items, turns: sample.turns)
        #expect(all.begins(sample.outline))
        all.update(sample.outline)
        #expect(all.held.count == sample.sections.count)
    }

    /// A section changed while it was held is not read again from the copy made before: the outline
    /// is asked for first.
    @Test func changesOutliveTheSectionsTheyAreOf() throws {
        let sample = Self.sample, last = sample.sections.count - 1
        var records = HeldRecords()
        records.install(sample.outline, [Self.contents[2], Self.contents[last]], since: 0)
        #expect(!records.isStale)
        var changed = try #require(Self.contents[2].items.first { $0.kind == "assistant" })
        changed.seq = sample.outline.seq + 1
        records.merge(items: [changed], turns: [])
        records.drop([sample.sections[2].start])
        #expect(records.isStale)

        // So many changes elsewhere that not all are noted: what was read before them is not taken.
        records.update(sample.outline)
        var seq = sample.outline.seq + 1
        let far = Self.contents[0..<last].flatMap(\.items).filter { $0.parentId == nil }
        #expect(far.count > 400)
        records.merge(items: far.map { item in seq += 1; var item = item; item.seq = seq; return item }, turns: [])
        records.take([Self.contents[4]], epoch: sample.outline.epoch, seq: sample.outline.seq)
        #expect(!records.held.contains(sample.sections[4].start) && records.isStale)
    }

    /// A request in a section not held, answered, does not come back to be answered again as other
    /// sections are read, or as the one it is in is read and let go.
    @Test func anAnsweredRequestStaysAnswered() throws {
        let sample = Self.sample, last = sample.sections.count - 1
        for readsItsOwn in [false, true] {
            var records = HeldRecords()
            records.install(sample.outline, [Self.contents[last]], since: 0)
            var request = Item(id: "asked", conversationId: "c", turnId: nil, position: sample.sections[0].start, kind: "request",
                               status: "pending", data: .object([:]), seq: sample.outline.seq + 1)
            records.merge(items: [request], turns: [])
            #expect(records.items["asked"]?.status == "pending")
            if readsItsOwn {
                var own = Self.contents[0]
                own.items.insert(request, at: 0)
                records.take([own], epoch: sample.outline.epoch, seq: .max)
                #expect(records.place["asked"] == sample.sections[0].start)
            }
            request.status = "completed"
            request.seq += 1
            records.merge(items: [request], turns: [])
            if readsItsOwn { records.drop([sample.sections[0].start]) }
            records.take([Self.contents[2]], epoch: sample.outline.epoch, seq: .max)
            #expect(records.items["asked"]?.status != "pending", "read its own: \(readsItsOwn)")
            if !readsItsOwn {
                // An in-flight read of its section from before the answer does not bring "pending" back.
                var staleSection = Self.contents[0]
                var older = request
                older.status = "pending"
                older.seq -= 1
                staleSection.items.insert(older, at: 0)
                records.take([staleSection], epoch: sample.outline.epoch, seq: older.seq)
                #expect(records.items["asked"]?.status == "completed")
                records.drop([sample.sections[0].start])
                records.take([Self.contents[3]], epoch: sample.outline.epoch, seq: .max)
                #expect(records.items["asked"] == nil)
            }
        }
    }

    @Test(arguments: [false, true]) func anySectionsHeldShowTheirRowsOfTheWhole(coordinator: Bool) throws {
        let sample = Self.sample, contents = Self.contents
        #expect(sample.outline.sections.contains { $0.parts?.isEmpty == false })
        var random = Random(state: 7)
        let steps = sample.items.filter { $0.parentId == nil && !["user", "assistant"].contains($0.kind) }.map(\.id)
        for round in 0..<60 {
            let toggled = round % 3 == 0 ? Set(sample.turns.filter { _ in Bool.random(using: &random) }.map(\.id) + sample.turns.filter(\.isReverted).map { "reverted:\($0.id)" }) : []
            let opened = round % 4 == 1 ? Set(steps.filter { _ in Int.random(in: 0..<5, using: &random) == 0 }.flatMap { [$0, "steps:\($0)"] }) : []
            let builder = builder(coordinator: coordinator, toggled: toggled, opened: opened)
            let all = builder.rows(items: sample.items, turns: Dictionary(uniqueKeysWithValues: sample.turns.map { ($0.id, $0) }), defaultAgent: "fake")
            var records = HeldRecords()
            let last = sample.sections.count - 1
            records.install(sample.outline, [contents[last]], since: 0)
            // Some stretch, and at times a lone section elsewhere, then what their runs reach.
            let first = Int.random(in: 0...last, using: &random)
            var near = Set((first...min(last, first + Int.random(in: 0..<4, using: &random))).map { sample.sections[$0].start })
            if round % 2 == 0 { near.insert(sample.sections[Int.random(in: 0...last, using: &random)].start) }
            near.insert(sample.sections[last].start)
            while true {
                near = records.reach(from: near, foldsExchanges: coordinator)
                let missing = near.subtracting(records.held)
                if missing.isEmpty { break }
                records.take(contents.filter { missing.contains($0.start) }, epoch: sample.outline.epoch, seq: .max)
            }
            for item in sample.items where opened.contains(item.id) && records.items[item.id]?.inner == true {
                records.take(inner: sample.items.filter { $0.parentId == item.id }, of: item.id)
            }
            compare(records, all: all, with: builder, note: "round \(round), held \(records.held.sorted())")
            // The outline told again changes nothing of what is held.
            records.update(sample.outline)
            compare(records, all: all, with: builder, note: "round \(round), outline again")
            // Let go again, what stays is as if the rest had never been here.
            let kept = Set([sample.sections[last].start, sample.sections[first].start])
            records.drop(records.held.subtracting(kept))
            var fresh = HeldRecords()
            fresh.install(sample.outline, contents.filter { kept.contains($0.start) }, since: 0)
            let differ = Set(records.shownItems.map(\.id)).symmetricDifference(fresh.shownItems.map(\.id)).compactMap { records.items[$0] ?? fresh.items[$0] }
                // The steps of one opened, which stays itself.
                .filter { $0.parentId == nil }
            #expect(differ.isEmpty, "round \(round)")
            #expect(Set(records.turns.keys) == Set(fresh.turns.keys) && records.layout == fresh.layout && records.place == fresh.place)
        }
    }
}
