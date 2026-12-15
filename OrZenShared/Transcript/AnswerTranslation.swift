import OrZenKit
import SwiftUI

/// Answers and thoughts put into Chinese in place, the same on the Mac and the phone.
extension TranscriptRows {
    /// The machine that translates: the conversation's own when it has the plugin, else any
    /// connected one that has.
    var translator: HostModel? {
        if let host, host.isConnected, host.offers("translate.text") { return host }
        return app?.hosts.first { $0.isConnected && $0.offers("translate.text") }
    }

    /// An answer or a thought in Chinese or back: fetched the first time, shown at once after.
    func toggleTranslation(_ itemId: String) {
        guard let model, !model.translating.contains(itemId), let item = model.items[itemId] else { return }
        if model.translations[itemId] != nil {
            rewriting.insert(itemId)
            model.flipTranslation(itemId)
            return
        }
        guard let translator else { return }
        let conversationId = translator === host ? model.id : nil
        // A paragraph at a time, a few to a request, every request at once; each shown as it
        // comes back, the rest still in English until theirs does.
        let text = item.text
        let chunks = TranslationChunks.split(text)
        let kept = partial.removeValue(forKey: itemId).flatMap { $0.text == text ? $0.translated : nil } ?? [:]
        let batches = TranslationChunks.batches(chunks).filter { batch in batch.contains { kept[$0] == nil } }
        guard !batches.isEmpty else { return }
        let batched = translator.offers("translate.batch")
        model.translation(itemId, waiting: true)
        // Shown as they come, but never while the words are still being rewritten for the last.
        let arrivals = TranslationArrivals { [weak self, weak model] translated in
            let shown = chunks.enumerated().compactMap { index, chunk in translated[index].map { $0.isEmpty ? nil : $0 } ?? chunk.text }
            self?.rewriting.insert(itemId)
            model?.translation(itemId, waiting: true, text: shown.joined(separator: "\n\n"))
        }
        arrivals.translated = kept
        Task { [weak self, weak model] in
            var failure: Error?
            await withTaskGroup(of: (indices: [Int], texts: [String]?, error: String?).self) { group in
                for batch in batches {
                    let texts = batch.map { chunks[$0].text }
                    group.addTask {
                        do {
                            let result = batched ? try await translator.translate(batch: texts, conversationId: conversationId)
                                : [try await translator.translate(texts.joined(separator: "\n\n"), conversationId: conversationId)]
                            return (batch, result, nil)
                        } catch {
                            return (batch, nil, error.localizedDescription)
                        }
                    }
                }
                for await result in group {
                    guard let texts = result.texts else {
                        failure = failure ?? NSError(domain: "translate", code: 0, userInfo: [NSLocalizedDescriptionKey: result.error ?? ""])
                        continue
                    }
                    // Without the plugin's batches, one text for them all, in the first's place.
                    if texts.count == result.indices.count {
                        for (index, text) in zip(result.indices, texts) { arrivals.translated[index] = text }
                    } else if let first = result.indices.first, let text = texts.first {
                        arrivals.translated[first] = text
                        for index in result.indices.dropFirst() { arrivals.translated[index] = "" }
                    }
                    arrivals.arrived()
                }
            }
            await arrivals.settle()
            model?.translation(itemId, waiting: false)
            if failure != nil {
                if !arrivals.translated.isEmpty { self?.partial[itemId] = (text, arrivals.translated) }
                model?.dropTranslation(itemId)
            }
            if let failure { self?.app?.lastError = String(localized: "翻译失败：\(failure.localizedDescription)") }
        }
    }
}

/// The batches of one translation as they come back. Each is shown at once, unless the words are
/// still being rewritten for the one before: then it waits for that to end, with any others that
/// come meanwhile, so one rewrite never starts over another.
@MainActor
final class TranslationArrivals {
    var translated: [Int: String] = [:]
    private let show: ([Int: String]) -> Void
    private var shownAt: ContinuousClock.Instant?
    private var held = false
    private static let gap = Duration.milliseconds(Int(Rewrite.duration * 1000) + 80)

    init(show: @escaping ([Int: String]) -> Void) { self.show = show }

    func arrived() {
        guard let shownAt, ContinuousClock.now < shownAt + Self.gap else { return showNow() }
        guard !held else { return }
        held = true
        Task { [weak self] in
            try? await Task.sleep(until: shownAt + Self.gap)
            self?.release()
        }
    }

    /// Once the last batch is in: what is held back is shown before the translation ends.
    func settle() async {
        guard held, let shownAt else { return }
        try? await Task.sleep(until: shownAt + Self.gap)
        release()
    }

    private func release() {
        guard held else { return }
        held = false
        showNow()
    }

    private func showNow() {
        shownAt = .now
        show(translated)
    }
}
