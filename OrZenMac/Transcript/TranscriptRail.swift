import AppKit
import OrZenKit

/// Your messages in the stretches of a conversation that are not on this device, for the marks
/// down the margin.
struct FarPrompts {
    struct Prompt {
        var mark: PromptRail.Mark
        var position: Int

        init(_ prompt: PromptsResult.Prompt) {
            // Its first words, as the rows' own give them.
            var answer = ""
            for block in MarkdownBlocks.parse(prompt.answer) where answer.count < 160 {
                guard let words = PromptRail.words(of: block) else { continue }
                answer = String((answer.isEmpty ? words : answer + " " + words).prefix(160))
            }
            mark = PromptRail.Mark(id: prompt.id, text: prompt.text, answer: answer)
            position = prompt.position
        }
    }

    /// The most marks shown: 3 points apart, as many as a tall window's margin has room for.
    static let most = 250
    /// The most the Host gives at once.
    static let page = 400

    var epoch = ""
    var prompts: [Prompt] = []
    /// The positions they are all of.
    var from = 0, to = 0
    var asking = false

    func covers(_ first: Int, _ end: Int) -> Bool { from <= first && end <= to }
}

/// The marks of your messages down the transcript's left margin (`PromptRail`): which there are,
/// where they stand, which one is read, and going to one.
extension TranscriptController {
    /// The marks follow your messages among the rows built, each with the start of its answer, and
    /// those the Host lists of the stretches that are not here; three or more, with room beside the
    /// text, show them. Of very many, those nearest to what is read: no more stand apart down a margin.
    func updateRail() {
        var marks: [PromptRail.Mark] = [], places: [(row: Int, share: CGFloat)] = []
        let blanks = rowPlaces.blanks
        var next = 0, passed = 0
        for index in rows.indices {
            if passed < blanks.count, blanks[passed].row == index {
                let blank = blanks[passed]
                passed += 1
                while next < far.prompts.count, far.prompts[next].position < blank.start { next += 1 }
                let first = next
                while next < far.prompts.count, far.prompts[next].position < blank.end { next += 1 }
                guard first < next else { continue }
                for (number, prompt) in far.prompts[first..<next].enumerated() where self.index(of: prompt.mark.id) == nil {
                    marks.append(prompt.mark)
                    places.append((index, (CGFloat(number) + 0.5) / CGFloat(next - first)))
                }
                continue
            }
            let row = rows[index]
            if case .user(let message) = row.content {
                guard !message.text.isEmpty else { continue }
                marks.append(PromptRail.Mark(id: row.id, text: message.text, answer: ""))
                places.append((index, 0))
                continue
            }
            // The answer's first words in the same turn, enough for the preview's three lines: held
            // at that length, an answer streaming in stops changing the marks.
            guard case .block(let block) = row.content, let last = marks.indices.last,
                  rows[places[last].row].turnId == row.turnId, marks[last].answer.utf16.count < 160,
                  let words = PromptRail.words(of: block) else { continue }
            let joined = marks[last].answer.isEmpty ? words : marks[last].answer + " " + words
            marks[last].answer = String(joined.prefix(160))
        }
        if marks.count > FarPrompts.most {
            let top = topRowIndex()
            let here = places.firstIndex { $0.row >= top } ?? marks.count
            // In steps, so that they stay put while the text moves a little.
            let first = min(max(0, (here - FarPrompts.most / 2) / 50 * 50), marks.count - FarPrompts.most)
            marks = Array(marks[first..<(first + FarPrompts.most)])
            places = Array(places[first..<(first + FarPrompts.most)])
        }
        let shown = marks.count >= 3
        rail.places = shown ? places : []
        rail.show(shown ? marks : [], current: nil)
        placeRail()
        lightRail()
    }

    /// Your messages in the stretches that are not here, asked of the Host: around what is read, and
    /// again once that has moved on past them.
    func fetchFarPrompts() {
        guard let model, let host, host.isConnected, host.offers("conversation.prompts"), !far.asking,
              !model.records.layout.spaces.isEmpty, let here = section(ofRow: topRowIndex()), let at = model.records.index(at: here) else { return }
        let outline = model.records.outline
        /// The section as many messages on from here, or back.
        func reach(_ count: Int, _ step: Int) -> Int {
            var index = at, left = count
            while left > 0, outline.indices.contains(index + step) { index += step; left -= outline[index].shape?.messages ?? 0 }
            return index
        }
        let near = reach(FarPrompts.most / 4, -1)...reach(FarPrompts.most / 4, 1)
        guard far.epoch != model.records.epoch || !far.covers(outline[near.lowerBound].start, model.records.end(of: near.upperBound)) else { return }
        let before = model.records.end(of: reach(FarPrompts.page / 2, 1)), epoch = model.records.epoch
        far.asking = true
        Task { [weak self] in
            let result: PromptsResult? = try? await host.connection.request("conversation.prompts", [
                "id": .string(model.id), "typed": true, "limit": .number(Double(FarPrompts.page)), "before": .number(Double(min(before, 1 << 53)))])
            let prompts = await Task.detached { (result?.prompts ?? []).reversed().map(FarPrompts.Prompt.init) }.value
            guard let self else { return }
            self.far.asking = false
            guard let result, self.model === model else { return }
            let first = result.prompts.count < FarPrompts.page ? Int.min : result.prompts.last?.position ?? .min
            self.far = FarPrompts(epoch: epoch, prompts: prompts, from: first, to: before)
            self.updateRail()
        }
    }

    /// Down the left margin, between the fades, where Codex has them.
    func placeRail() {
        let bounds = scrollView.bounds
        let margin = (bounds.width - columnWidth) / 2
        let inset: CGFloat = 14
        // All of it in sight, there is nowhere to go.
        let fits = table.frame.height <= clip.bounds.height - insets.top - insets.bottom
        rail.isHidden = rail.suppressed || rail.marks.isEmpty || margin < inset + PromptRail.column + 8 || fits
        guard !rail.isHidden else { return }
        let top = fades.top.upperBound, bottom = bounds.height - fades.bottom.lowerBound
        let height = max(0, bounds.height - top - bottom)
        let width = min(PromptRail.column + 12 + PromptRail.previewWidth, bounds.width - inset - 20)
        rail.frame = CGRect(x: inset, y: scrollView.isFlipped ? top : bottom, width: width, height: height)
        rail.middle = bounds.height / 2 - top
    }

    /// The message being read: the last one whose top is above the upper third of the view. Near
    /// either end the line moves out to that edge, faster than the text, so it passes every
    /// message's top on the way: the last messages, short, never rose to the upper third, and at the
    /// very bottom the third from last stayed lit.
    func lightRail() {
        guard !rail.isHidden, !rail.marks.isEmpty else { return }
        if let picked = rail.picked {
            rail.light(picked)
            return
        }
        let height = clip.bounds.height - insets.top - insets.bottom
        let scrolled = clip.bounds.origin.y + insets.top
        // How far the text scrolls in all, and how far along it is from either end.
        let range = max(1, table.frame.height - height)
        let fromTop = min(range, max(0, scrolled)), fromBottom = range - fromTop
        let reach = range < height ? height * fromTop / range : max(min(fromTop, height / 3), height - fromBottom)
        let line = scrolled + reach
        // The rows are in order, so their tops are too: halve the range until one is left.
        let places = rail.places
        var low = 0, high = places.count - 1, lit = 0
        while low <= high {
            let middle = (low + high) / 2
            let rect = table.rect(ofRow: places[middle].row + 1)
            if rect.minY + rect.height * places[middle].share <= line { lit = middle; low = middle + 1 } else { high = middle - 1 }
        }
        rail.light(lit)
    }

    /// The words a quote in your message quotes, brought into view.
    func jump(toQuote words: String) {
        quoted(words) { [weak self] index in
            guard let self, self.rows.indices.contains(index) else { return }
            self.jump(to: self.rows[index].id)
        }
    }

    /// Glides to one of your messages, its top just under the title's fade.
    func jump(to id: String) {
        guard let index = index(of: id) else {
            guard let prompt = far.prompts.first(where: { $0.mark.id == id }) else { return }
            return reveal(prompt.position) { [weak self] in if self?.index(of: id) != nil { self?.jump(to: id) } }
        }
        model?.dropUnread()
        pinned = false
        stopGliding()
        rail.picked = rail.marks.firstIndex { $0.id == id }
        lightRail()
        table.tile()
        let most = max(-insets.top, table.frame.height - clip.bounds.height + insets.bottom)
        let y = min(most, max(-insets.top, table.rect(ofRow: index + 1).minY - fades.top.upperBound - 8))
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.3
            context.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1)
            clip.animator().setBoundsOrigin(NSPoint(x: 0, y: y))
        }
    }
}
