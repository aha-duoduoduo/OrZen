import OrZenKit
import SwiftUI

/// How evenly an answer arrives on screen (`scripts/scale-check.sh`, `--answers` for this alone): the
/// same made-up answer sent slowly, at a middling pace, fast and in bursts (节奏 in Host/test/fake-pi.ts),
/// with each frame written down: the time, where the answer's first row is on screen, how much of the
/// answer shows (a word half faded in counts half) and how much had come. `answers-<rhythm>.txt` next
/// to the results; `scripts/lib/arrive-table.py` says how steady the movement was.
extension ScaleProbe {
    static let rhythms = ["慢", "中", "快", "阵"]

    func arrivals(_ id: String, _ host: HostModel) async -> [String: Any] {
        app.selection = .conversation(host: host.id, id: id)
        guard await wait(30, { Self.page(id)?.rows.isEmpty == false }), let rows = Self.page(id) as? any Scrolls else { return ["error": "not shown"] }
        try? await Task.sleep(for: .seconds(2))
        var told: [String: Any] = [:]
        for rhythm in Self.rhythms { told[rhythm] = await arrival(rhythm, id, host, rows) }
        return told
    }

    private func arrival(_ rhythm: String, _ id: String, _ host: HostModel, _ rows: any Scrolls) async -> [String: Any] {
        guard let model = rows.model else { return [:] }
        rows.probeToFoot()
        try? await Task.sleep(for: .seconds(1))
        let before = Set(model.items.keys)
        try? await host.send(text: "连着 3 遍 节奏 \(rhythm)", to: id)
        _ = await wait(60) { model.turns.values.contains { $0.isRunning } }
        var lines = "", answer: String?, quiet = 0.0
        let cpu = Self.processor, started = CACurrentMediaTime()
        await withCheckedContinuation { done in
            FrameTicker { now in
                if answer == nil { answer = model.items.values.first { $0.kind == "assistant" && !before.contains($0.id) && !$0.text.isEmpty }?.id }
                if let answer, let index = rows.index(of: "\(answer)#0") {
                    let came = model.items[answer]?.text.utf16.count ?? 0
                    lines += String(format: "%.5f %.2f %.1f %d\n", now, rows.probeTop(ofRow: index), rows.probeInk(answer, at: now), came)
                }
                if model.turns.values.contains(where: { $0.isRunning }) { quiet = now }
                guard now - quiet < 2.5, now - started < 120 else { done.resume(); return false }
                return true
            }.start()
        }
        let took = CACurrentMediaTime() - started
        try? lines.write(to: file.deletingLastPathComponent().appendingPathComponent("answers-\(rhythm).txt"), atomically: true, encoding: .utf8)
        return ["processor": (Self.processor - cpu) / took * 100]
    }
}

extension ScaleProbe.Scrolls {
    /// How much of an answer shows, in characters.
    func probeInk(_ id: String, at now: CFTimeInterval) -> Double {
        guard pacer.progress?.id == id, let out = pacer.progress?.out else { return Double(model?.items[id]?.text.utf16.count ?? 0) }
        return Double(out) - probeHidden(at: now)
    }
}

#if os(macOS)
extension TranscriptController { func probeHidden(at now: CFTimeInterval) -> Double { wordFade.hidden(at: now) } }
#else
extension TranscriptController { func probeHidden(at now: CFTimeInterval) -> Double { wordFade.hidden(at: now) } }
#endif
