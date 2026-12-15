import OrZenKit
import SwiftUI

/// How the transcript does with a long conversation, measured in the app itself
/// (`scripts/scale-check.sh`): with `-OrZenScaleProbe <file>` and `-OrZenScaleConversations <id>,…`,
/// each is opened, scrolled, gone into, searched, written to and left and come back to, as a person
/// would, and what each took goes to the file, a line of JSON a conversation. Only in test builds.
@MainActor
final class ScaleProbe: NSObject {
    /// The transcripts, by conversation.
    static var shown: [String: Weak] = [:]
    /// Every transcript bound so far, to see which are let go.
    static var bound: [Weak] = []
    static var alive: Int { living.count }

    /// The transcript of a conversation on screen: the phone may have several pages of one.
    static func page(_ id: String) -> TranscriptRows? { bound.lazy.compactMap(\.rows).last { $0.model?.id == id && $0.isSeen } ?? shown[id]?.rows }
    private static var living: [ObjectIdentifier: TranscriptRows] {
        bound.removeAll { $0.rows == nil }
        return Dictionary(bound.compactMap { $0.rows.map { (ObjectIdentifier($0), $0) } }, uniquingKeysWith: { first, _ in first })
    }
    /// As many as the app keeps: the phone's last four pages, the Mac's last six and two ahead.
    #if os(iOS)
    private static let mostPages = 4
    #else
    private static let mostPages = 8
    #endif
    /// What came from the Host, in bytes.
    nonisolated(unsafe) static var received = 0
    /// How many sections were read, here or from the Host, and how often each, in this part, within a
    /// second of being let go: once is a place come by again, or the other end of a run of exchanges
    /// folded into one line; more than once, it is let go and read in a round.
    static var sections = 0
    private static var again: [String: Int] = [:]
    private static var gone: [String: CFTimeInterval] = [:]
    /// The probe scrolls, as a hand on the text or the scroll bar.
    private(set) static var isMoving = false

    static func read(_ starts: [Int], of id: String) {
        sections += starts.count
        let now = CACurrentMediaTime()
        for start in starts where gone["\(id):\(start)"].map({ now - $0 < 1 }) == true { again["\(id):\(start)", default: 0] += 1 }
    }

    static func letGo(_ starts: Set<Int>, of id: String) {
        guard running != nil || frames != nil else { return }
        for start in starts { gone["\(id):\(start)"] = CACurrentMediaTime() }
    }
    private static var running: ScaleProbe?

    struct Weak {
        weak var rows: TranscriptRows?
        init(_ rows: TranscriptRows) { self.rows = rows }
    }

    /// The whole text's height and where the top of what shows is in it, for each app's own to give.
    protocol Scrolls: TranscriptRows {
        var probeRange: ClosedRange<CGFloat> { get }
        var probePlace: CGFloat { get set }
        /// 2 while a finger drags the text, 1 as it coasts after it.
        var probeHand: Int { get }
        /// In a stack of pages, under the one shown or the one itself.
        var probeStacked: Bool { get }
        /// Where the top of a row is on screen.
        func probeTop(ofRow index: Int) -> CGFloat
        func probeToFoot()
        /// How much of the answer arriving is laid out and does not show yet, in characters.
        func probeHidden(at now: CFTimeInterval) -> Double
    }

    /// Out of the person's way, behind their windows, the Mac would put the app to sleep: its timers
    /// then came every quarter of a second (2026-12-14).
    private let awake = ProcessInfo.processInfo.beginActivity(options: [.userInitiated, .latencyCritical], reason: "measuring")
    let app: AppModel
    let file: URL
    private let ids: [String]
    /// What is known of the conversation being measured; its steps are told in the log as they come.
    private var result: [String: Any] = [:] {
        didSet { for (key, value) in result where oldValue[key] == nil { Perf.log.info("scale \(key, privacy: .public)=\(String(describing: value), privacy: .public)") } }
    }
    private var answers: [(gaps: [Double], builds: [Double], mains: [Double])] = []

    /// `-OrZenScaleFrames <file>`: while a UI test scrolls with a finger, each frame's place and how
    /// far a row on screen went since the last.
    private static var frames: FrameLog?

    static func startIfRequested(_ app: AppModel) {
        if frames == nil, let path = UserDefaults.standard.string(forKey: "OrZenScaleFrames") {
            frames = FrameLog(URL(fileURLWithPath: path))
        }
        guard running == nil, let path = UserDefaults.standard.string(forKey: "OrZenScaleProbe"),
              let ids = UserDefaults.standard.string(forKey: "OrZenScaleConversations") else { return }
        let probe = ScaleProbe(app, file: URL(fileURLWithPath: path), ids: ids.split(separator: ",").map(String.init))
        running = probe
        Task { await probe.run() }
    }

    private init(_ app: AppModel, file: URL, ids: [String]) {
        self.app = app
        self.file = file
        self.ids = ids
    }

    /// Seen, wherever the person at the Mac has gone meanwhile.
    static var isOn: Bool { running != nil }

    static func answered(gaps: [Double], builds: [Double], mains: [Double]) { running?.answers.append((gaps, builds, mains)) }

    private func run() async {
        guard await wait(60, { self.ids.allSatisfy { id in self.app.hosts.contains { $0.conversations[id] != nil } } }) else { return write(["error": "no conversations"]) }
        try? await Task.sleep(for: .seconds(2))
        for id in ids {
            guard let host = app.hosts.first(where: { $0.conversations[id] != nil }) else { continue }
            result = ["id": id, "title": host.conversations[id]?.title ?? ""]
            // How evenly answers arrive, in the first: `-OrZenScaleAnswers only` leaves the rest out.
            let only = UserDefaults.standard.string(forKey: "OrZenScaleAnswers") == "only"
            if !only { await measure(id, host) }
            if only || id == ids.first(where: { host.conversations[$0]?.isCoordinator != true }) { result["arrive"] = await arrivals(id, host) }
            write(result)
            if only { break }
        }
        write(["done": true])
    }

    // MARK: One conversation

    private func measure(_ id: String, _ host: HostModel) async {
        let long = host.conversations[id]?.title.contains("一轮") == true
        let before = Self.received
        result["openMs"] = await timed { self.app.selection = .conversation(host: host.id, id: id) } until: { self.settled(id) }
        guard let rows = Self.page(id) as? any Scrolls else { return result["error"] = "not shown" }
        try? await Task.sleep(for: .seconds(2))
        result["openBytes"] = Self.received - before
        result["items"] = rows.model?.records.outline.reduce(0) { $0 + $1.items } ?? 0
        result["sections"] = rows.model?.records.outline.count ?? 0
        result["heightAtOpen"] = Int(rows.probeRange.upperBound - rows.probeRange.lowerBound)
        result["memoryMB"] = Self.memory

        // A coordinator's, most of it folded into lines, is only gone through; opened again after the
        // others, its page is a new one, and the one before must not be there to let go of what it reads.
        if host.conversations[id]?.isCoordinator == true {
            rows.probeToFoot()
            try? await Task.sleep(for: .seconds(1.5))
            result["bar"] = await scroll(rows, speed: (rows.probeRange.upperBound - rows.probeRange.lowerBound) / 4, for: 4)
            result["rest"] = await rest(rows)
            // The phone's pages lie one over another, to go back to: those are not left over.
            let away = Self.living.values.filter { ($0 as? any Scrolls)?.probeStacked != true }
            result["pagesOver"] = max(0, away.count - Self.mostPages)
            return rows.probeToFoot()
        }
        if !long {
            result["scroll"] = await scroll(rows, speed: 3000, for: 8)
            result["fling"] = await scroll(rows, speed: 12000, for: 4)
            try? await Task.sleep(for: .seconds(1))
            // The scroll bar dragged through all of it, up in four seconds.
            rows.probeToFoot()
            try? await Task.sleep(for: .seconds(1.5))
            let span = rows.probeRange.upperBound - rows.probeRange.lowerBound
            result["bar"] = await scroll(rows, speed: span / 4, for: 4)
            try? await Task.sleep(for: .seconds(1.5))
            result["middleMs"] = await timed { rows.pinned = false; rows.probePlace = rows.probeRange.lowerBound + span / 2 } until: { self.filled(rows) }
            try? await Task.sleep(for: .seconds(1))
            result["topMs"] = await timed { rows.probePlace = rows.probeRange.lowerBound } until: { self.filled(rows) }
            try? await Task.sleep(for: .seconds(1))
            result["footMs"] = await timed { rows.probeToFoot() } until: { self.filled(rows) }
            try? await Task.sleep(for: .seconds(1))
            result["find"] = await find(rows, "第 34 轮")
            rows.probeToFoot()
            try? await Task.sleep(for: .seconds(1))
        }
        await answer(id, host, rows, long ? "先做 5000 步 连着 8 遍" : "连着 8 遍", long: long)
        if !long {
            if let turn = rows.rows.last(where: { if case .header(let header) = $0.content { header.steps > 0 } else { false } }), let key = turn.turnId {
                let shown = rows.rows.count
                result["openTurnMs"] = await timed { rows.toggleTurn(key, row: turn.id) } until: { rows.rows.count != shown }
                rows.toggleTurn(key, row: turn.id)
                try? await Task.sleep(for: .seconds(1))
            }
            await leaveAndReturn(id, host)
            result["away"] = await changedAway(id, host, rows)
        }
        if !long { result["rest"] = await rest(rows) }
        if !long, result["items"] as? Int ?? 0 < 20_000 { await walk(rows) }
        result["heightAtEnd"] = Int(rows.probeRange.upperBound - rows.probeRange.lowerBound)
        result["memoryEndMB"] = Self.memory
        result["heldItems"] = rows.model?.records.items.count ?? 0
        result["rows"] = rows.rows.count
        rows.probeToFoot()
    }

    /// The text goes by at a constant speed, up from the foot. `jumps`: how often what was on screen
    /// was not where the scrolling had put it; `blank`, the share of frames with a stretch not here yet.
    private func scroll(_ rows: any Scrolls, speed: CGFloat, for seconds: Double) async -> [String: Any] {
        var gaps: [Double] = [], blank = 0, jumps = 0, farthest: CGFloat = 0, last = 0.0, held: (id: String, top: CGFloat)?
        let started = CACurrentMediaTime()
        rows.pinned = false
        Self.again = [:]
        var most = 0
        Self.isMoving = true
        defer { Self.isMoving = false }
        await withCheckedContinuation { done in
            let ticker = FrameTicker { now in
                defer { last = now }
                if last > 0 { gaps.append((now - last) * 1000) }
                if let mark = held, let index = rows.index(of: mark.id) {
                    let moved = abs(rows.probeTop(ofRow: index) - mark.top)
                    if moved > 1.5 { jumps += 1; farthest = max(farthest, moved) }
                }
                if !self.filled(rows) { blank += 1 }
                most = max(most, rows.model?.records.items.count ?? 0)
                guard now - started < seconds, rows.probePlace > rows.probeRange.lowerBound + 1 else { done.resume(); return false }
                if last > 0 { rows.probePlace = max(rows.probeRange.lowerBound, rows.probePlace - speed * min(0.05, now - last)) }
                held = nil
                if let seen = rows.visibleRows(), let index = seen.rows.first(where: { rows.blank(rows.rows[$0]) == nil }) {
                    held = (rows.rows[index].id, rows.probeTop(ofRow: index))
                }
                return true
            }
            ticker.start()
        }
        return ["frames": Self.spread(gaps), "late": gaps.filter { $0 > 25 }.count, "of": gaps.count, "blank": blank, "jumps": jumps, "farthest": Int(farthest),
                "held": most, "again": Self.again.count, "rounds": Self.again.values.count { $0 > 1 }]
    }

    /// Brought to places all over the text and left there: what is on screen comes, and from then on no
    /// section is read and nothing moves. `restless`, the places where it went on (2026-12-14: a
    /// coordinator's exchanges were read and let go of twenty times a second, the text flashing).
    private func rest(_ rows: any Scrolls) async -> [String: Any] {
        let places = 60
        var restless: [String] = [], blank = 0
        rows.pinned = false
        for index in 0..<places {
            let span = rows.probeRange.upperBound - rows.probeRange.lowerBound
            rows.probePlace = rows.probeRange.lowerBound + span * (1 - (CGFloat(index) + 0.5) / CGFloat(places))
            if await !wait(5, { self.filled(rows) }) { blank += 1 }
            // What is near comes too, until a third of a second passes without a read: a line that
            // stands for hundreds of turns reads them all, once.
            var last = Self.sections, since = CACurrentMediaTime()
            let settled = await wait(20) {
                if Self.sections != last { last = Self.sections; since = CACurrentMediaTime() }
                return CACurrentMediaTime() - since > 0.35
            }
            let before = Self.sections, seen = rows.visibleRows()?.rows.first(where: { rows.blank(rows.rows[$0]) == nil }).map { (id: rows.rows[$0].id, top: rows.probeTop(ofRow: $0)) }
            try? await Task.sleep(for: .milliseconds(250))
            let moved = seen.map { seen in rows.index(of: seen.id).map { abs(rows.probeTop(ofRow: $0) - seen.top) } ?? .infinity } ?? 0
            if !settled || Self.sections != before || moved > 1 {
                let here = rows.visibleRows().flatMap { rows.section(ofRow: $0.rows.lowerBound) } ?? -1
                restless.append("\(index):\(here):\(Self.sections - before):\(Int(min(moved, 9999)))")
                Perf.log.info("scale restless \(restless.last!, privacy: .public)")
            }
        }
        return ["places": places, "restless": restless.count, "blank": blank, "where": restless]
    }

    /// Over the whole text, so every section has been laid out and its height is its own: how far off
    /// the whole was as it opened, in hundredths, and the most one place was.
    private func walk(_ rows: any Scrolls) async {
        let guessed = rows.model?.heights, outline = rows.model?.records.outline ?? []
        rows.pinned = false
        rows.probePlace = rows.probeRange.lowerBound
        while rows.probePlace < rows.probeRange.upperBound - 1 {
            _ = await wait(10) { self.filled(rows) }
            rows.probePlace = min(rows.probeRange.upperBound, rows.probePlace + (rows.visibleRows()?.height ?? 600))
            try? await Task.sleep(for: .milliseconds(20))
        }
        guard let guessed, let heights = rows.model?.heights else { return }
        var before: CGFloat = 0, now: CGFloat = 0, farthest: CGFloat = 0
        for section in outline {
            before += guessed.height(of: section, open: [], folds: false)
            now += heights.height(of: section, open: [], folds: false)
            farthest = max(farthest, abs(before - now))
        }
        result["heightOff"] = abs(before / max(1, now) - 1) * 100
        result["placeOff"] = farthest / max(1, now) * 100
    }

    private func find(_ rows: any Scrolls, _ words: String) async -> [String: Any] {
        var first: Double?, counts = 0
        let started = CACurrentMediaTime(), before = Self.received
        let told = rows.onMatches
        rows.onMatches = { count, _ in counts = count }
        rows.find(words)
        _ = await wait(60) {
            if first == nil, let row = rows.found.current?.row, rows.index(of: row) != nil { first = (CACurrentMediaTime() - started) * 1000 }
            return rows.searched && rows.seeking == nil && rows.found.unread.isEmpty
        }
        let all = (CACurrentMediaTime() - started) * 1000
        if first == nil, await wait(10, { rows.found.current.flatMap { rows.index(of: $0.row) } != nil }) { first = (CACurrentMediaTime() - started) * 1000 }
        let next = await timed { rows.moveMatch(1) } until: { rows.seeking == nil && rows.revealing == nil && self.filled(rows) }
        rows.onMatches = told
        rows.find(nil)
        return ["firstMs": first ?? -1, "allMs": all, "count": counts, "nextMs": next, "held": rows.model?.records.held.count ?? 0, "bytes": Self.received - before]
    }

    /// A long answer arriving, with how evenly it showed and what the app took for it.
    private func answer(_ id: String, _ host: HostModel, _ rows: any Scrolls, _ text: String, long: Bool) async {
        guard let model = rows.model else { return }
        answers = []
        var sending: String?
        result["sentMs"] = await timed {
            sending = model.showSending(text, attachments: [])
            rows.pinned = true
        } until: { sending.map { rows.index(of: $0) != nil || model.recordOf[$0] != nil } ?? false }
        try? await host.send(text: text, to: id)
        _ = await wait(120) { model.turns.values.contains { $0.isRunning } }
        if long {
            result["stepsMs"] = await timed(300) {} until: { model.items.values.contains { $0.kind == "assistant" && $0.text.count > 200 && $0.status == "running" } }
        }
        let cpu = Self.processor, started = CACurrentMediaTime(), memory = Self.memory
        var frames: [Double] = [], last = 0.0, going = true
        let ticker = FrameTicker { now in
            if last > 0 { frames.append((now - last) * 1000) }
            last = now
            return going
        }
        ticker.start()
        _ = await wait(180) { !model.turns.values.contains { $0.isRunning } && !self.answers.isEmpty }
        going = false
        let took = CACurrentMediaTime() - started
        result["answer"] = [
            "seconds": took, "processor": (Self.processor - cpu) / took * 100, "memoryMB": memory, "frames": Self.spread(frames), "late": frames.filter { $0 > 25 }.count,
            "of": frames.count, "gap": Self.spread(answers.flatMap(\.gaps)), "build": Self.spread(answers.flatMap(\.builds)), "main": Self.spread(answers.flatMap(\.mains)),
            "steps": answers.reduce(0) { $0 + $1.builds.count }
        ]
        try? await Task.sleep(for: .seconds(1))
    }

    /// To another conversation and back, ten times.
    private func leaveAndReturn(_ id: String, _ host: HostModel) async {
        guard let other = host.conversations.keys.first(where: { $0 != id && !ids.contains($0) }) ?? ids.first(where: { $0 != id }) else { return }
        let before = Self.received
        var times: [Double] = []
        for _ in 0..<10 {
            app.selection = .conversation(host: host.id, id: other)
            try? await Task.sleep(for: .milliseconds(600))
            times.append(await timed { self.app.selection = .conversation(host: host.id, id: id) } until: { self.settled(id) })
            try? await Task.sleep(for: .milliseconds(600))
        }
        result["returnMs"] = Self.spread(times)
        result["returnBytes"] = Self.received - before
    }

    /// Left somewhere up in it, the conversation changes above and below that place; opened again,
    /// its first frame has the changes, and the place is where it was. Nothing is laid out meanwhile.
    private func changedAway(_ id: String, _ host: HostModel, _ rows: any Scrolls) async -> [String: Any] {
        guard let model = rows.model else { return [:] }
        rows.pinned = false
        rows.probePlace = max(rows.probeRange.lowerBound, rows.probeRange.upperBound - 4000)
        _ = await wait(5) { self.filled(rows) }
        try? await Task.sleep(for: .seconds(1.5))
        guard let seen = rows.visibleRows()?.rows, let place = rows.rows[seen].dropFirst().first, let index = rows.index(of: place.id),
              let turn = rows.rows[..<seen.lowerBound].last(where: { row in
                  if case .header(let header) = row.content { header.steps > 0 && row.turnId != place.turnId && row.turnId != rows.rows[seen.lowerBound].turnId } else { false }
              })?.turnId else { return [:] }
        let top = rows.probeTop(ofRow: index)
        app.selection = .new
        try? await Task.sleep(for: .seconds(1))
        let before = rows.shownRevision, height = rows.rowHeights.reduce(0, +)
        for _ in 0..<3 {
            model.toggle(turn: turn)
            try? await Task.sleep(for: .milliseconds(100))
        }
        let laid = rows.shownRevision != before
        app.selection = .conversation(host: host.id, id: id)
        _ = await wait(10) { rows.isSeen && rows.visibleRows() != nil }
        let stale = rows.shownRevision < model.revision, grew = rows.rowHeights.reduce(0, +) - height
        let moved = rows.index(of: place.id).map { abs(rows.probeTop(ofRow: $0) - top) } ?? -1
        model.toggle(turn: turn)
        try? await Task.sleep(for: .seconds(1))
        rows.probeToFoot()
        try? await Task.sleep(for: .seconds(1))
        return ["laid": laid ? 1 : 0, "stale": stale ? 1 : 0, "moved": Double(moved), "grew": Double(grew)]
    }

    // MARK: Looking

    private func settled(_ id: String) -> Bool {
        guard let rows = Self.page(id) as? any Scrolls, !rows.rows.isEmpty else { return false }
        return rows.isSeen && filled(rows)
    }

    /// Nothing on screen is a stretch that is not here.
    private func filled(_ rows: any Scrolls) -> Bool {
        guard let seen = rows.visibleRows(), !seen.rows.isEmpty else { return false }
        return seen.rows.allSatisfy { rows.blank(rows.rows[$0]) == nil }
    }

    private func timed(_ limit: Double = 30, _ body: () -> Void, until done: @escaping () -> Bool) async -> Double {
        let started = CACurrentMediaTime()
        body()
        return await wait(limit, done) ? (CACurrentMediaTime() - started) * 1000 : -1
    }

    /// Looked at each frame.
    func wait(_ limit: Double, _ done: @escaping () -> Bool) async -> Bool {
        if done() { return true }
        let started = CACurrentMediaTime()
        return await withCheckedContinuation { found in
            FrameTicker { now in
                if done() { found.resume(returning: true); return false }
                if now - started > limit { found.resume(returning: false); return false }
                return true
            }.start()
        }
    }

    static func spread(_ values: [Double]) -> [String: Double] {
        let sorted = values.sorted()
        guard let most = sorted.last else { return [:] }
        func at(_ share: Double) -> Double { (sorted[min(sorted.count - 1, Int(Double(sorted.count) * share))] * 10).rounded() / 10 }
        return ["p50": at(0.5), "p95": at(0.95), "max": (most * 10).rounded() / 10]
    }

    /// Seconds of processor time so far.
    static var processor: Double {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        func seconds(_ time: timeval) -> Double { Double(time.tv_sec) + Double(time.tv_usec) / 1e6 }
        return seconds(usage.ru_utime) + seconds(usage.ru_stime)
    }

    static var memory: Int {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let read = withUnsafeMutablePointer(to: &info) { $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) } }
        return read == KERN_SUCCESS ? Int(info.phys_footprint / 1_048_576) : 0
    }

    private func write(_ line: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]) else { return }
        data.append(0x0A)
        if let handle = try? FileHandle(forWritingTo: file) { handle.seekToEndOfFile(); handle.write(data); try? handle.close() } else { try? data.write(to: file) }
    }
}

/// What a hand scrolling sees, a line a frame: the time, the place, how far the first row on screen
/// moved since the last frame, 1 when a stretch on screen was not here, whether a finger drags
/// the text (2), it coasts (1) or rests (0), how many sections were read so far, the lowest
/// place, and how many transcripts are alive.
@MainActor
private final class FrameLog {
    private var lines = "", held: (id: String, top: CGFloat)?, last = 0.0

    init(_ file: URL) {
        FileManager.default.createFile(atPath: file.path, contents: nil)
        let handle = try? FileHandle(forWritingTo: file)
        FrameTicker { [weak self] now in
            guard let self else { return false }
            guard let rows = ScaleProbe.shown.values.lazy.compactMap({ $0.rows as? any ScaleProbe.Scrolls }).first(where: \.isSeen) else { return true }
            let place = rows.probePlace
            let moved = self.held.flatMap { held in rows.index(of: held.id).map { rows.probeTop(ofRow: $0) - held.top } }
            var blank = 0
            self.held = nil
            if let seen = rows.visibleRows() {
                let here = seen.rows.filter { rows.blank(rows.rows[$0]) == nil }
                blank = here.count == seen.rows.count ? 0 : 1
                // Not the first, which a change above could take off screen.
                if let index = here.dropFirst().first ?? here.first { self.held = (rows.rows[index].id, rows.probeTop(ofRow: index)) }
            }
            self.lines += String(format: "%.4f %.1f %@ %d %d %d %.1f %d\n", now, place, moved.map { String(format: "%.1f", $0) } ?? "-", blank, rows.probeHand, ScaleProbe.sections, rows.probeRange.upperBound, ScaleProbe.alive)
            if now - self.last > 0.5 {
                self.last = now
                handle?.write(Data(self.lines.utf8))
                self.lines = ""
            }
            return true
        }.start()
    }
}

/// Calls back each frame until told no.
@MainActor
final class FrameTicker: NSObject {
    private let body: (CFTimeInterval) -> Bool
    private var link: CADisplayLink?

    init(_ body: @escaping (CFTimeInterval) -> Bool) { self.body = body }

    func start() {
        #if os(macOS)
        let link = NSScreen.main!.displayLink(target: self, selector: #selector(frame(_:)))
        #else
        let link = CADisplayLink(target: self, selector: #selector(frame(_:))).atFullRate()
        #endif
        // The link holds it until it is done.
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func frame(_ link: CADisplayLink) {
        guard body(CACurrentMediaTime()) else {
            link.invalidate()
            self.link = nil
            return
        }
    }
}

#if os(macOS)
extension TranscriptController: ScaleProbe.Scrolls {
    var probeRange: ClosedRange<CGFloat> { let top = -insets.top; return top...max(top, foot) }
    var probePlace: CGFloat {
        get { clip.bounds.origin.y }
        set { stopGliding(); clip.scroll(to: NSPoint(x: 0, y: newValue)) }
    }
    var probeHand: Int { isMoving ? 1 : 0 }
    var probeStacked: Bool { false }
    func probeTop(ofRow index: Int) -> CGFloat { table.rect(ofRow: index + 1).minY - clip.bounds.origin.y }
    func probeToFoot() { goToBottom() }
}
#else
extension TranscriptController: ScaleProbe.Scrolls {
    var probeRange: ClosedRange<CGFloat> { let top = -collectionView.contentInset.top; return top...max(top, foot) }
    var probePlace: CGFloat {
        get { collectionView.contentOffset.y }
        set { stopGliding(); collectionView.contentOffset.y = newValue }
    }
    var probeHand: Int { collectionView.isTracking ? 2 : collectionView.isDecelerating ? 1 : 0 }
    var probeStacked: Bool { owner?.navigationController != nil }
    func probeTop(ofRow index: Int) -> CGFloat { layout.tops[index] - collectionView.contentOffset.y }
    func probeToFoot() { follow() }
}
#endif
